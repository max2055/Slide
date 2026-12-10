import { afterEach, expect, it, vi } from 'vitest';
import { authFetch } from '../../../api/index.ts';
import { SystemEventsPageElement } from './system-events.ts';

vi.mock('../../../api/index.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../api/index.ts')>(), authFetch: vi.fn(),
}));

const eventId = '8a3957d6-0fad-4ea8-8a74-3f5b5a8e7b44';
const investigationId = 'b9f9b923-33f0-448c-a6f7-64d9b8e6e098';
const json = (data: object, status = 200) => new Response(JSON.stringify(data), { status });

afterEach(() => { document.body.replaceChildren(); vi.resetAllMocks(); });

it.each(['详情', '创建调查草稿'])('clears displayed facts and investigation links if %s is denied', async action => {
  vi.mocked(authFetch).mockImplementation(async (url) => {
    if (url === '/api/platform/observations') return json({ system: { collection: { effective: true } } });
    if (url === '/api/platform/system-events') return json({ truncated: false, items: [{
      eventId, component: 'api', occurredAt: '2026-11-26T01:30:00.000Z', summary: '受权限约束的异常', disposition: 'suppressed', investigationId: null,
    }, {
      eventId: '21cc3e44-fd89-4a61-86dd-ffb2bbe85d49', component: 'agent', occurredAt: '2026-11-26T01:31:00.000Z',
      summary: '已关联其他调查的异常', disposition: 'suppressed', investigationId,
    }] });
    if (action === '创建调查草稿' && url === '/api/platform/system-events/' + eventId)
      return json({ eventId, component: 'api', summary: '受权限约束的异常', occurredAt: '2026-11-26T01:30:00.000Z', fact: {} });
    return json({ error: 'INVESTIGATION_NOT_FOUND' }, 404);
  });
  const page = new SystemEventsPageElement();
  document.body.append(page);
  const root = page.shadowRoot!;
  await vi.waitFor(() => expect(root.querySelectorAll('[data-event-id]')).toHaveLength(2));
  const row = root.querySelector(`[data-event-id="${eventId}"]`)!.closest('tr')!;
  row.querySelector('button')!.click();
  if (action === '创建调查草稿') {
    await vi.waitFor(() => expect(root.querySelector('app-dialog')).not.toBeNull());
    [...root.querySelectorAll<HTMLButtonElement>('app-dialog button')].find(item => item.textContent?.trim() === action)!.click();
  }
  await vi.waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toContain('无访问权限'));
  expect(root.querySelectorAll('[data-event-id]')).toHaveLength(0);
  expect(root.querySelector('a')).toBeNull();
  expect(root.querySelector('pre')).toBeNull();
  expect(root.querySelector<HTMLButtonElement>('.btn-refresh')?.disabled).toBe(false);
});

it('keeps the original event visible when the draft receipt belongs to a different event', async () => {
  vi.mocked(authFetch).mockImplementation(async (url) => {
    if (url === '/api/platform/observations') return json({ system: { collection: { effective: true } } });
    if (url === '/api/platform/system-events') return json({ truncated: false, items: [{
      eventId, component: 'api', occurredAt: '2026-11-26T01:30:00.000Z', summary: '等待调查的异常', disposition: 'suppressed', investigationId: null,
    }] });
    if (url === '/api/platform/system-events/' + eventId) return json({
      eventId, component: 'api', occurredAt: '2026-11-26T01:30:00.000Z', summary: '等待调查的异常', fact: {},
    });
    return json({ id: investigationId, eventId: '21cc3e44-fd89-4a61-86dd-ffb2bbe85d49', modelInvoked: false });
  });
  const page = new SystemEventsPageElement();
  document.body.append(page);
  const root = page.shadowRoot!;
  await vi.waitFor(() => expect(root.querySelector('[data-event-id]')).not.toBeNull());
  root.querySelector<HTMLButtonElement>('tbody button')!.click();
  await vi.waitFor(() => expect(root.querySelector('app-dialog')).not.toBeNull());
  const button = [...root.querySelectorAll<HTMLButtonElement>('app-dialog button')].find(item => item.textContent?.trim() === '创建调查草稿')!;
  button.click();
  await vi.waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toContain('调查保存回执未确认'));
  expect(root.querySelector('[data-event-id]')?.getAttribute('data-event-id')).toBe(eventId);
  expect(root.querySelector('a')).toBeNull();
  expect(button.disabled).toBe(false);
});

it('loads the exact historical record even when it falls outside the latest list', async () => {
  vi.mocked(authFetch).mockImplementation(async url => {
    if (url === '/api/platform/observations') return json({ system: { collection: { effective: false } } });
    if (url === '/api/platform/system-events') return json({ truncated: true, items: [] });
    return json({ eventId, fact: { summary: '可定位的历史事实' } });
  });
  const page = new SystemEventsPageElement();
  page.eventId = eventId;
  document.body.append(page);
  await vi.waitFor(() => expect(page.shadowRoot?.querySelector('pre')?.textContent).toContain('可定位的历史事实'));
  expect(authFetch).toHaveBeenCalledWith('/api/platform/system-events/' + eventId, expect.anything());
  expect(page.shadowRoot?.querySelector('app-empty-state')).toBeNull();
  expect(page.shadowRoot?.querySelector('app-dialog details')?.hasAttribute('open')).toBe(false);
  expect(authFetch).not.toHaveBeenCalledWith(expect.stringMatching(/\/investigation$/), expect.anything());
});

it.each([
  [{ configured: false, effective: false }, '记录采集已关闭'],
  [{ configured: true, effective: false }, '此实例的记录采集尚未生效'],
  [{ effective: false }, '暂无法确认记录采集状态'],
])('keeps historical empty state and accurately reports collection configuration', async (collection, note) => {
  vi.mocked(authFetch).mockImplementation(async url => url === '/api/platform/observations'
    ? json({ system: { collection } }) : json({ items: [], truncated: false }));
  const page = new SystemEventsPageElement();
  document.body.append(page);
  await vi.waitFor(() => expect(page.shadowRoot?.textContent).toContain(note));
  expect(page.shadowRoot?.querySelector('app-empty-state')?.getAttribute('title')).toBe('暂无异常记录');
});

it('does not retain an event list when collection observation is denied in parallel', async () => {
  let reply!: (value: Response) => void;
  vi.mocked(authFetch).mockImplementation(async url => url === '/api/platform/observations'
    ? new Promise(resolve => { reply = resolve; }) : json({
      items: [{ eventId, summary: '受保护的异常', component: 'api', occurredAt: '2026-11-26T01:30:00.000Z' }],
      truncated: false,
    }));
  const page = new SystemEventsPageElement();
  document.body.append(page);
  await vi.waitFor(() => expect(page.shadowRoot?.querySelector('tbody')).not.toBeNull());
  reply(json({}, 403));
  await vi.waitFor(() => expect(page.shadowRoot?.querySelector('[role=alert]')?.textContent).toContain('无访问权限'));
  expect(page.shadowRoot?.querySelector('tbody')).toBeNull();
});
