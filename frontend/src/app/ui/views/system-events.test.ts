import { afterEach, expect, it, vi } from 'vitest';
import { authFetch } from '../../../api/index.ts';
import { deferred, jsonResponse } from '../../../testing/test-harness.ts';
import { SystemEventsPageElement } from './system-events.ts';

vi.mock('../../../api/index.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../api/index.ts')>(), authFetch: vi.fn(),
}));

const eventId = '8a3957d6-0fad-4ea8-8a74-3f5b5a8e7b44';
const investigationId = 'b9f9b923-33f0-448c-a6f7-64d9b8e6e098';
const mkItem = (summary: string, extra: Record<string, unknown> = {}) =>
  ({ eventId, component: 'api', occurredAt: '2026-11-26T01:30:00.000Z', summary, disposition: 'suppressed', investigationId: null, ...extra });
const mountPage = (id?: string) => {
  const page = new SystemEventsPageElement();
  if (id) page.eventId = id;
  document.body.append(page);
  return page.shadowRoot!;
};

afterEach(() => { document.body.replaceChildren(); vi.resetAllMocks(); });

it.each(['详情', '创建调查草稿'])('clears displayed facts and investigation links if %s is denied', async (action) => {
  vi.mocked(authFetch).mockImplementation(async (url) => {
    if (url === '/api/platform/observations') return jsonResponse({ system: { collection: { effective: true } } });
    if (url === '/api/platform/system-events') return jsonResponse({ truncated: false, items: [
      mkItem('受权限约束的异常'),
      mkItem('已关联其他调查的异常', { eventId: '21cc3e44-fd89-4a61-86dd-ffb2bbe85d49', component: 'agent', occurredAt: '2026-11-26T01:31:00.000Z', investigationId }),
    ] });
    if (action === '创建调查草稿' && url === `/api/platform/system-events/${eventId}`) return jsonResponse({ ...mkItem('受权限约束的异常'), fact: {} });
    return jsonResponse({ error: 'INVESTIGATION_NOT_FOUND' }, 404);
  });
  const root = mountPage();
  await vi.waitFor(() => expect(root.querySelectorAll('[data-event-id]')).toHaveLength(2));
  root.querySelector(`[data-event-id="${eventId}"]`)!.closest('tr')!.querySelector('button')!.click();
  if (action === '创建调查草稿') {
    await vi.waitFor(() => expect(root.querySelector('app-dialog')).not.toBeNull());
    [...root.querySelectorAll<HTMLButtonElement>('app-dialog button')].find((b) => b.textContent?.trim() === action)!.click();
  }
  await vi.waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toContain('无访问权限'));
  expect(root.querySelectorAll('[data-event-id]')).toHaveLength(0);
  expect([root.querySelector('a'), root.querySelector('pre'), root.querySelector<HTMLButtonElement>('.btn-refresh')?.disabled]).toEqual([null, null, false]);
});

it('keeps the original event visible when the draft receipt belongs to a different event', async () => {
  vi.mocked(authFetch).mockImplementation(async (url) => {
    if (url === '/api/platform/observations') return jsonResponse({ system: { collection: { effective: true } } });
    if (url === '/api/platform/system-events') return jsonResponse({ truncated: false, items: [mkItem('等待调查的异常')] });
    if (url === `/api/platform/system-events/${eventId}`) return jsonResponse({ ...mkItem('等待调查的异常'), fact: {} });
    return jsonResponse({ id: investigationId, eventId: '21cc3e44-fd89-4a61-86dd-ffb2bbe85d49', modelInvoked: false });
  });
  const root = mountPage();
  await vi.waitFor(() => expect(root.querySelector('[data-event-id]')).not.toBeNull());
  root.querySelector<HTMLButtonElement>('tbody button')!.click();
  await vi.waitFor(() => expect(root.querySelector('app-dialog')).not.toBeNull());
  const button = [...root.querySelectorAll<HTMLButtonElement>('app-dialog button')].find((b) => b.textContent?.trim() === '创建调查草稿')!;
  button.click();
  await vi.waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toContain('调查保存回执未确认'));
  expect([root.querySelector('[data-event-id]')?.getAttribute('data-event-id'), root.querySelector('a'), button.disabled]).toEqual([eventId, null, false]);
});

it('loads the exact historical record even when it falls outside the latest list', async () => {
  vi.mocked(authFetch).mockImplementation(async (url) => url === '/api/platform/observations'
    ? jsonResponse({ system: { collection: { effective: false } } })
    : url === '/api/platform/system-events' ? jsonResponse({ truncated: true, items: [] }) : jsonResponse({ eventId, fact: { summary: '可定位的历史事实' } }));
  const root = mountPage(eventId);
  await vi.waitFor(() => expect(root.querySelector('pre')?.textContent).toContain('可定位的历史事实'));
  expect(authFetch).toHaveBeenCalledWith(`/api/platform/system-events/${eventId}`, expect.anything());
  expect(root.querySelector('app-empty-state')).toBeNull();
  expect(root.querySelector('app-dialog details')?.hasAttribute('open')).toBe(false);
  expect(authFetch).not.toHaveBeenCalledWith(expect.stringMatching(/\/investigation$/), expect.anything());
});

it.each([
  [{ configured: false, effective: false }, '记录采集已关闭'],
  [{ configured: true, effective: false }, '此实例的记录采集尚未生效'],
  [{ effective: false }, '暂无法确认记录采集状态'],
])('keeps historical empty state and accurately reports collection configuration', async (collection, note) => {
  vi.mocked(authFetch).mockImplementation(async (url) => url === '/api/platform/observations' ? jsonResponse({ system: { collection } }) : jsonResponse({ items: [], truncated: false }));
  const root = mountPage();
  await vi.waitFor(() => expect(root.textContent).toContain(note));
  expect(root.querySelector('app-empty-state')?.getAttribute('title')).toBe('暂无异常记录');
});

it('does not retain an event list when collection observation is denied in parallel', async () => {
  const reply = deferred<Response>();
  vi.mocked(authFetch).mockImplementation(async (url) => url === '/api/platform/observations' ? reply.promise : jsonResponse({ items: [mkItem('受保护的异常')], truncated: false }));
  const root = mountPage();
  await vi.waitFor(() => expect(root.querySelector('tbody')).not.toBeNull());
  reply.resolve(jsonResponse({}, 403));
  await vi.waitFor(() => expect(root.querySelector('[role=alert]')?.textContent).toContain('无访问权限'));
  expect(root.querySelector('tbody')).toBeNull();
});
