import { afterEach, expect, it, vi } from 'vitest';
const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
import './platform-observations.js';

const initialLocation = location.pathname + location.search + location.hash;
const from = '2026-12-10T02:00:00Z';
const to = '2026-12-10T02:05:00Z';
const healthy = { component: 'agent', eventType: 'runtime.turn', count: 4, failures: 0, lastObservedAt: to };
const failure = { component: 'api', eventType: 'request.completed', errorCode: 'HTTP_503',
  count: 3, failures: 2, lastObservedAt: from, correlationIds: ['fixture-correlation'] };
const snapshot = {
  schemaVersion: 1, releaseId: 'fixture-release', commitSha: 'f'.repeat(40),
  logs: { from, to, persistence: 'process-local', groups: [healthy, failure], gaps: ['LOG_EVIDENCE_STALE'] },
};

async function mount(data: unknown = snapshot) {
  authFetch.mockImplementation(async () => Response.json(data));
  const view = document.createElement('platform-observations-page');
  document.body.append(view);
  await vi.waitFor(() => expect(view.shadowRoot?.querySelector<HTMLButtonElement>('.btn-refresh')?.disabled).toBe(false));
  return view.shadowRoot!;
}

afterEach(() => {
  document.body.replaceChildren();
  history.replaceState(null, '', initialLocation);
  authFetch.mockReset();
});

it('forwards historical scope, keeps failures first and shows limits of the current window', async () => {
  const scope = { from, to, component: 'api' };
  history.replaceState(null, '', '/health?' + new URLSearchParams({ view: 'observations', ...scope, unrelated: 'omit' }));
  const root = await mount();
  expect(authFetch).toHaveBeenCalledWith('/api/platform/observations?' + new URLSearchParams(scope));
  expect([...root.querySelectorAll('select')].map(select => select.value)).toEqual(['custom', 'api']);
  expect(root.textContent).toContain('最新日志已超过 5 分钟');
  expect(root.textContent).toContain('重启后清空');
  expect(root.querySelector('tbody tr')?.textContent).toContain('HTTP_503');
  expect(root.textContent).not.toContain('部署一致性');
  expect(root.textContent).not.toContain('自动分析');
});

it('uses rolling time windows and forwards the selected server-side component', async () => {
  history.replaceState(null, '', '/health?view=observations&unrelated=preserve');
  const root = await mount();
  const [range, component] = root.querySelectorAll('select');
  expect(authFetch).toHaveBeenLastCalledWith('/api/platform/observations');
  range.value = '30';
  range.dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(authFetch.mock.lastCall?.[0]).toContain('?from='));
  const selected = new URL(authFetch.mock.lastCall![0], location.origin);
  expect(Date.now() - Date.parse(selected.searchParams.get('from')!)).toBeGreaterThanOrEqual(30 * 60_000);
  expect(selected.searchParams.get('to')).toBeNull();
  component.value = 'ws';
  component.dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(authFetch.mock.lastCall?.[0]).toContain('component=ws'));
  expect(location.search).toContain('unrelated=preserve');
});

it('shows only failures when filtered and retains correlation and real version details on demand', async () => {
  const root = await mount();
  const toggle = root.querySelector('input[type=checkbox]') as HTMLInputElement;
  toggle.checked = true;
  toggle.dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(root.querySelectorAll('tbody tr')).toHaveLength(1));
  root.querySelector<HTMLButtonElement>('tbody button')!.click();
  await vi.waitFor(() => expect(root.querySelector('app-dialog pre')?.textContent).toContain('fixture-correlation'));
  expect(root.querySelector('.version')?.textContent).toContain('fixture-release');
});

it('provides a recovery action for expired or invalid links', async () => {
  history.replaceState(null, '', '/health?view=observations&from=bad&component=api');
  authFetch.mockResolvedValueOnce(new Response(null, { status: 400 })).mockResolvedValueOnce(Response.json(snapshot));
  const view = document.createElement('platform-observations-page');
  document.body.append(view);
  const root = view.shadowRoot!;
  await vi.waitFor(() => expect(root.querySelector('[role=alert]')?.textContent).toContain('恢复默认范围'));
  root.querySelector<HTMLButtonElement>('[role=alert] button')!.click();
  await vi.waitFor(() => expect(authFetch).toHaveBeenLastCalledWith('/api/platform/observations'));
  expect(location.search).toBe('?view=observations');
});

it('reloads the scope when the URL changes within running logs', async () => {
  history.replaceState(null, '', '/health?view=observations&component=collector');
  const root = await mount();
  expect(root.querySelectorAll('select')[1].value).toBe('collector');
  history.replaceState(null, '', '/health?view=observations&component=metrics');
  window.dispatchEvent(new PopStateEvent('popstate'));
  await vi.waitFor(() => expect(authFetch).toHaveBeenLastCalledWith('/api/platform/observations?component=metrics'));
  await vi.waitFor(() => expect(root.querySelectorAll('select')[1].value).toBe('metrics'));
});
