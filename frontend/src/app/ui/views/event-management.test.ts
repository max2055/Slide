import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../../api/index.js', () => ({ authFetch: vi.fn(async (url: string) =>
  url.startsWith('/api/metrics/template-events/')
    // These fixtures are legacy events, so the production evidence API returns
    // 404, rather than a successful legacy event-list payload.
    ? { ok: false, status: 404, json: async () => ({ code: 'TEMPLATE_EVENT_NOT_FOUND' }) }
    : { ok: true, json: async () => ({ items: [], total: 0 }) }) }));
import { authFetch } from '../../../api/index.js';
import { EventManagementPage } from './event-management.js';

describe('migrated attention event states', () => {
  afterEach(() => { document.body.replaceChildren(); vi.mocked(authFetch).mockReset(); });
  it.each([403, 503, 200])('clears facts and never renders a successful empty state on invalid read %s', async status => {
    const page = new EventManagementPage() as any;
    Object.assign(page, {events:[{id:1,title:'private',severity:'warning',status:'open'}], selectedEvent:{id:1}, eventMembers:[{title:'secret'}], loading:false});
    vi.mocked(authFetch).mockResolvedValue({ok:status===200,status,json:async()=>({})} as Response);
    await page._loadEvents();
    expect(page.events).toEqual([]); expect(page.selectedEvent).toBeNull(); expect(page.eventMembers).toEqual([]);
    expect(page.loadError).toBeTruthy();
    expect(page.stats).toBeNull();
  });
  it('invalidates a pending list on unmount', async () => {
    const page = new EventManagementPage() as any;
    let release!:(value:Response)=>void;
    vi.mocked(authFetch).mockImplementationOnce(()=>new Promise(resolve=>release=resolve));
    vi.mocked(authFetch).mockResolvedValue({ok:true,json:async()=>({})} as Response);
    const pending=page._loadEvents();
    page.disconnectedCallback();
    release({ok:true,json:async()=>({items:[{id:99,title:'late private'}]})} as Response);
    await pending; expect(page.events).toEqual([]);
  });
  it('opens the exact authorized event directly without querying the event list', async () => {
    const api = vi.mocked(authFetch);
    let finishLogs!: (response: Response) => void;
    api.mockImplementation(async url => {
      const path = String(url);
      if (path.endsWith('/logs')) return new Promise(resolve => { finishLogs = resolve; });
      if (path.endsWith('/events/22899')) return { ok: true, json: async () => ({
        id: 22899, title: '磁盘阈值', severity: 'warning', status: 'resolved', alerts: [],
      }) } as unknown as Response;
      return { ok: false, status: 404 } as Response;
    });
    const page = new EventManagementPage();
    page.eventId = 22899;
    page.returnTo = '/workbench?investigation=original';
    document.body.append(page);
    try {
      await vi.waitFor(() => expect(page.shadowRoot!.querySelector('h3')?.textContent).toContain('#22899'));
      expect(page.shadowRoot!.querySelector('.record-meta')?.textContent).toContain('0 条关联告警');
    } finally {
      finishLogs({ ok: true, json: async () => [] } as unknown as Response);
    }
    expect(page.shadowRoot!.querySelector('.record-status')?.textContent).toContain('已解决');
    expect(page.shadowRoot!.querySelector('a[href*="investigation=original"]')?.textContent).toBe('返回调查');
    expect(api.mock.calls.map(([url]) => String(url)).filter(url => url.startsWith('/api/alerts/')))
      .toEqual(['/api/alerts/events/22899', '/api/alerts/events/22899/logs']);
    page.returnTo = '//elsewhere.test/workbench?investigation=original';
    await page.updateComplete;
    expect(page.shadowRoot!.querySelector('a[href*="investigation="]')).toBeNull();
  });
  it.each([
    [{ assigned_to: 802 }, '用户 #802'],
    [{ assignee: '张工', assigned_to: 802 }, '张工'],
    [{ assignee: '  ', assigned_to: 802 }, '用户 #802'],
    [{ assigned_to: null }, '未分配'],
    [{ assigned_to: 0 }, '未分配'],
    [{ assigned_to: 2.5 }, '未分配'],
    [{ assigned_to: '802' }, '未分配'],
  ])('renders the assignee from authorized event detail %j', async (assignment, expected) => {
    vi.mocked(authFetch).mockImplementation(async url => {
      const requestPath = String(url);
      if (requestPath.endsWith('/events/42/logs')) return new Response('[]');
      if (requestPath.endsWith('/events/42')) return new Response(JSON.stringify({
        id: 42, title: '事件内容', severity: 'warning', status: 'open', alerts: [], ...assignment,
      }));
      return new Response(null, { status: 404 });
    });
    const page = new EventManagementPage();
    page.eventId = 42;
    document.body.append(page);
    await vi.waitFor(() => {
      const row = [...page.shadowRoot!.querySelectorAll('.detail-row')]
        .find(item => item.querySelector('.label')?.textContent === '负责人');
      expect(row?.querySelector('.value')?.textContent?.trim()).toBe(expected);
    });
  });
  it('clears previously rendered facts if the latest logs read denies access', async () => {
    let finishLogs!: (response: Response) => void;
    vi.mocked(authFetch).mockImplementation(async url => {
      if (String(url).endsWith('/logs')) return new Promise(resolve => { finishLogs = resolve; });
      if (String(url).endsWith('/events/42')) return new Response(JSON.stringify({
        id: 42, title: '事件内容', severity: 'warning', status: 'resolved', alerts: [],
      }));
      return new Response(null, { status: 404 });
    });
    const page = new EventManagementPage();
    page.eventId = 42;
    document.body.append(page);
    await vi.waitFor(() => expect(page.shadowRoot!.querySelector('h3')?.textContent).toContain('事件内容'));
    finishLogs(new Response(null, { status: 403 }));
    await vi.waitFor(() => expect(page.shadowRoot!.querySelector('[role="alert"]')?.textContent).toContain('不可访问'));
    expect(page.shadowRoot!.querySelector('h3')).toBeNull();
  });
});

describe('manual recovery confirmation', () => {
  afterEach(() => document.body.replaceChildren());

  async function renderEvent(extra: Record<string, unknown> = {}) {
    const page = new EventManagementPage();
    const event = { id: '1', status: 'resolved', title: 'fixture', severity: 'warning', alert_count: 0, ...extra };
    Object.assign(page, { _loadEvents: async () => {}, events: [event], selectedEvent: event, loading: false });
    document.body.append(page);
    await page.updateComplete;
    const evidence = page.shadowRoot!.querySelector('template-event-evidence') as any;
    await new Promise(resolve => setTimeout(resolve, 0));
    await evidence.updateComplete;
    expect(evidence.shadowRoot.querySelector('h4')).toBeNull();
    expect(evidence.shadowRoot.querySelector('[role="alert"]')).toBeNull();
    return page.shadowRoot!;
  }

  it('asks for a manual basis and does not imply automatic metric verification', async () => {
    const root = await renderEvent();
    expect(root.textContent).toContain('人工确认恢复');
    expect(root.textContent).toContain('不代表客观指标观察窗验证通过');
    const input = root.querySelector<HTMLTextAreaElement>('[aria-label="人工恢复确认依据"]')!;
    expect(input.maxLength).toBe(1024);
    expect([...root.querySelectorAll('button')].find(b => b.textContent === '人工确认恢复')?.disabled).toBe(true);
    expect([...root.querySelectorAll('button')].some(b => b.textContent === '关闭事件')).toBe(false);
  });

  it('keeps actor/time/reason visible after close and identifies legacy unknown actors', async () => {
    const root = await renderEvent({ status: 'closed', verification_passed_at: '2026-10-03T12:00:00Z', verification_actor_id: 42, verification_reason: 'checked manually' });
    expect(root.textContent).toContain('人工恢复确认');
    expect(root.textContent).toContain('42');
    expect(root.textContent).toContain('checked manually');
    expect(root.textContent).toContain('不代表客观指标观察窗验证通过');
    const legacy = await renderEvent({ verification_passed_at: '2026-10-03T12:00:00Z', verification_actor_id: null });
    expect(legacy.textContent).toContain('历史记录未提供');
  });
});

// MAX-584 / #657 and #656: preserve drafts and reject stale responses.
describe('event interaction recovery', () => {
  let actorId = 7000;
  let previousToken: string | null;
  const signIn = (id: number) => localStorage.setItem('token', `header.${btoa(JSON.stringify({ userId: id }))}.signature`);
  beforeEach(() => { previousToken = localStorage.getItem('token'); signIn(++actorId); });
  afterEach(() => {
    vi.mocked(authFetch).mockReset();
    document.body.replaceChildren();
    if (previousToken === null) localStorage.removeItem('token');
    else localStorage.setItem('token', previousToken);
  });
  const response = (body: unknown, ok = true, status = ok ? 200 : 500) => ({ ok, status, json: async () => body }) as Response;
  function pageWithDraft() {
    const page = new EventManagementPage() as any;
    Object.assign(page, { selectedEvent: { id: '1' }, noteText: ' note ', postmortemText: ' review ', showPostmortemForm: true,
      _loadEvents: async () => {}, _selectEvent: async () => {} });
    return page;
  }
  it('#1122 blocks a new note while the original outcome is unknown, even after editing', async () => {
    const page = pageWithDraft();
    const api = vi.mocked(authFetch);
    api.mockRejectedValueOnce(new Error('connection lost'));
    api.mockResolvedValue(response([]));
    await page._addNote();
    page._editNote('edited draft');
    await page._addNote();
    expect(api.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1);
    expect(page.noteText).toBe('edited draft');
  });
  it('#1122 explicitly retries the original payload and key after an inconclusive readback', async () => {
    const page = pageWithDraft();
    const api = vi.mocked(authFetch);
    api.mockResolvedValueOnce(response({ success: false, error: 'NOTE_OUTCOME_UNKNOWN' }, false, 503));
    await page._addNote();
    const first = api.mock.calls[0][1]!;
    expect(first).toMatchObject({ refreshAccess: false });
    const key = new Headers(first.headers).get('Idempotency-Key');
    page._editNote('edited draft');
    await page._retryPendingNote();
    expect(api).toHaveBeenCalledTimes(1);

    api.mockResolvedValueOnce(response([{
      action: 'note_added', actor_id: actorId + 1, note: JSON.stringify({ client_request_id: key, note: 'note' }),
    }]));
    await page._checkPendingNote();
    expect(String(api.mock.calls[1][0])).toMatch(/\/events\/1\/logs$/);
    expect(api).toHaveBeenCalledTimes(2);
    expect(page.noteText).toBe('edited draft');
    expect(page.pendingNote).not.toBeNull();

    window.addEventListener('slide-event-note-changed', () => signIn(actorId + 1), { once: true });
    await page._retryPendingNote();
    expect(api).toHaveBeenCalledTimes(2);
    signIn(actorId);
    page._restoreEventNote();
    expect(page.pendingNote.key).toBe(key);
    expect(page.noteText).toBe('edited draft');

    api.mockResolvedValueOnce(response({ success: true, deduplicated: true }));
    await page._retryPendingNote();
    const retry = api.mock.calls[2][1]!;
    expect(retry).toMatchObject({ refreshAccess: false });
    expect(new Headers(retry.headers).get('Idempotency-Key')).toBe(key);
    expect(retry.body).toBe(first.body);
    expect(page.pendingNote).toBeNull();
    expect(page.noteText).toBe('edited draft');
  });
  it('#1122 restores an in-flight note and edited draft only for the same event and actor', async () => {
    const api = vi.mocked(authFetch);
    let interrupt!: (error: Error) => void;
    const notePosts = () => api.mock.calls.filter(([, request]) => request?.method === 'POST');
    api.mockImplementation(async (url, options) => options?.method === 'POST'
      ? new Promise<Response>((_, reject) => { interrupt = reject; })
      : String(url).endsWith('/logs') ? response([]) : response({ id: String(url).split('/').at(-1) }));
    const page = pageWithDraft();
    document.body.append(page);
    const sending = page._addNote();
    const original = notePosts()[0][1]!;
    page._editNote('new draft during submission');
    page._clearDetail();
    page.remove();

    const reopened = pageWithDraft();
    document.body.append(reopened);
    await reopened._readDetail('2');
    expect(reopened.noteText).toBe('');
    expect(reopened.pendingNote).toBeNull();
    signIn(actorId + 1000);
    await reopened._readDetail('1');
    expect(reopened.noteText).toBe('');
    expect(reopened.pendingNote).toBeNull();
    signIn(actorId);
    await reopened._readDetail('1');
    expect(reopened.noteText).toBe('new draft during submission');
    expect(reopened.savedNote.sending).toBe(true);
    await reopened._addNote();
    expect(notePosts()).toHaveLength(1);

    interrupt(new Error('connection lost'));
    await sending;
    expect(reopened.savedNote.sending).toBe(false);
    expect(reopened.pendingNote.note).toBe('note');
    await reopened._checkPendingNote();
    expect(notePosts()).toHaveLength(1);
    api.mockResolvedValueOnce(response({ success: true, deduplicated: true }));
    await reopened._retryPendingNote();
    const retry = notePosts()[1][1]!;
    expect(new Headers(retry.headers).get('Idempotency-Key')).toBe(new Headers(original.headers).get('Idempotency-Key'));
    expect(retry.body).toBe(original.body);
    expect(reopened.noteText).toBe('new draft during submission');
  });
  it.each(['note', 'postmortem'])('preserves %s while pending and on failure, then clears on success', async kind => {
    const page = pageWithDraft();
    const field = kind === 'note' ? 'noteText' : 'postmortemText';
    const method = kind === 'note' ? '_addNote' : '_addPostmortem';
    let finish!: (r: Response) => void;
    vi.mocked(authFetch).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = page[method]();
    expect(page[field]).toBe(kind === 'note' ? ' note ' : ' review ');
    finish(kind === 'note' ? response({ error: 'write rejected' }, false, 400) : response({}, false));
    await pending;
    expect(page[field]).toBe(kind === 'note' ? ' note ' : ' review ');
    expect(page.showPostmortemForm).toBe(true);
    vi.mocked(authFetch).mockResolvedValueOnce(response({ success: true }));
    await page[method]();
    expect(page[field]).toBe('');
    const options = vi.mocked(authFetch).mock.calls.at(-1)![1]!;
    expect(JSON.parse(options.body as string)).toEqual(kind === 'note' ? { note: 'note' } : { postmortem: 'review' });
    if (kind === 'postmortem') expect(page.showPostmortemForm).toBe(false);
  });
  it.each(['note', 'postmortem'])('preserves %s on HTTP 200 business failure', async kind => {
    const page = pageWithDraft();
    vi.mocked(authFetch).mockResolvedValueOnce(response({ success: false, error: 'write rejected' }));
    await page[kind === 'note' ? '_addNote' : '_addPostmortem']();
    expect(page[kind === 'note' ? 'noteText' : 'postmortemText']).not.toBe('');
    expect(page.error).toBe('write rejected');
  });
  it('does not erase edits made during a successful save', async () => {
    const page = pageWithDraft();
    let finish!: (r: Response) => void;
    vi.mocked(authFetch).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = page._addPostmortem();
    page.postmortemText = 'new draft';
    finish(response({ success: true }));
    await pending;
    expect(page.postmortemText).toBe('new draft');
    expect(page.showPostmortemForm).toBe(true);
  });
  it.each(['note', 'postmortem'])('late %s save leaves another event draft intact', async kind => {
    const page = pageWithDraft();
    const field = kind === 'note' ? 'noteText' : 'postmortemText';
    let finish!: (r: Response) => void;
    vi.mocked(authFetch).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = page[kind === 'note' ? '_addNote' : '_addPostmortem']();
    page.selectedEvent = { id: '2' };
    // Even identical drafts must belong to the currently selected event.
    finish(response({ success: true }));
    await pending;
    expect(page[field]).toBe(kind === 'note' ? ' note ' : ' review ');
    expect(page.showPostmortemForm).toBe(true);
  });
  it('ignores late detail and logs even when returning to the same event', async () => {
    const page = new EventManagementPage() as any;
    const pending: Array<(r: Response) => void> = [];
    vi.mocked(authFetch).mockImplementation(() => new Promise(resolve => pending.push(resolve)));
    const old = page._selectEvent({ id: '1', title: 'old' });
    const middle = page._selectEvent({ id: '2' });
    const current = page._selectEvent({ id: '1', title: 'current' });
    pending[4](response({ id: '1', title: 'fresh', alerts: ['fresh member'] }));
    pending[5](response(['fresh log']));
    await current;
    pending[0](response({ id: '1', title: 'stale', alerts: ['stale member'] }));
    pending[1](response(['stale log']));
    pending[2](response({ id: '2' }));
    pending[3](response([]));
    await Promise.all([old, middle]);
    expect(page.selectedEvent.title).toBe('fresh');
    expect(page.eventMembers).toEqual(['fresh member']);
    expect(page.eventLogs).toEqual(['fresh log']);
  });
  it('preserves drafts when refreshing the same event and clears them when the event changes', async () => {
    const page = new EventManagementPage() as any;
    vi.mocked(authFetch).mockImplementation(async url => String(url).endsWith('/logs')
      ? response([]) : response({ id: String(url).split('/').at(-1) }));
    await page._readDetail(1);
    Object.assign(page, { noteText: 'note', postmortemText: 'review', recoveryVerificationReason: 'proof', showPostmortemForm: true });
    await page._readDetail(1);
    expect(page.noteText).toBe('note');
    await page._readDetail(2);
    expect([page.noteText, page.postmortemText, page.recoveryVerificationReason]).toEqual(['', '', '']);
    expect(page.showPostmortemForm).toBe(false);
  });
});

// MAX-572 / #430 / #659
 describe('event failure recovery', () => {
  afterEach(() => { vi.clearAllMocks(); localStorage.clear(); document.body.replaceChildren(); });
  const response = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 503, json: async () => body }) as Response;
  it('offers retry after loading fails and clears the old load error on success', async () => {
    const page = new EventManagementPage() as any;
    vi.mocked(authFetch).mockResolvedValue(response({}, false));
    await page._loadEvents();
    expect(page.loadError).toContain('503');
    expect(page.render().values).toBeDefined();
    vi.mocked(authFetch).mockResolvedValue(response({ items: [], total: 0 }));
    await page._loadEvents();
    expect(page.loadError).toBeNull();
  });
  it.each([{}, { analysisIds: [] }, { analysisIds: [], sessionKeys: [] }, { analysisIds: 'bad', sessionKeys: [] }, { analysisIds: [1], sessionKeys: [null] }, { success: false, analysisIds: [], sessionKeys: [] }])('discards invalid persisted RCA %j', async value => {
    localStorage.setItem('event_rca_result', JSON.stringify({ ...value, eventId: 1 }));
    const page = new EventManagementPage() as any;
    page._loadEvents = async () => {};
    document.body.append(page);
    await page.updateComplete;
    expect(page.rcaResult).toBeNull();
    expect(localStorage.getItem('event_rca_result')).toBeNull();
  });
  it('rejects business failure without persisting and accepts valid results', async () => {
    const page = new EventManagementPage() as any;
    page.selectedEvent = { id: '1' };
    vi.mocked(authFetch).mockResolvedValue(response({ success: false }));
    await page._triggerRCA();
    expect(page.rcaResult).toBeNull();
    expect(page.error).toContain('根因分析失败');
    expect(localStorage.getItem('event_rca_result')).toBeNull();
    vi.mocked(authFetch).mockResolvedValue(response({ success: true, analysisIds: [7], sessionKeys: ['session-7'] }));
    await page._triggerRCA();
    expect(page.error).toBeNull();
    expect(page.rcaResult.analysisIds).toEqual([7]);
    expect(JSON.parse(localStorage.getItem('event_rca_result')!).sessionKeys).toEqual(['session-7']);
  });
  it('accepts exact native investigation IDs and keeps them in the live receipt only', async () => {
    const page = new EventManagementPage() as any;
    const investigationId = 'b9f9b923-33f0-448c-a6f7-64d9b8e6e098';
    page.selectedEvent = { id: '1' };
    vi.mocked(authFetch).mockResolvedValue(response({ success: true, analysisIds: [], sessionKeys: [], investigationIds: [investigationId] }));
    await page._triggerRCA();
    expect(page.error).toBeNull();
    expect(page.rcaResult.investigationIds).toEqual([investigationId]);
    expect(localStorage.getItem('event_rca_result')).toBeNull();
  });
});

// Chief review MAX-572: queries must preserve the latest tab/page/refresh intent.
describe('latest event list query', () => {
  afterEach(() => { vi.resetAllMocks(); document.body.replaceChildren(); });
  const response = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 503, json: async () => body }) as Response;
  it.each(['tab', 'page', 'action'])('keeps latest %s result when older GET finishes last', async kind => {
    const page = new EventManagementPage() as any;
    const finish: Array<(r: Response) => void> = [];
    vi.mocked(authFetch).mockImplementation(() => new Promise(resolve => finish.push(resolve)));
    const old = page._loadEvents();
    if (kind === 'tab') page.activeListTab = 'resolved';
    if (kind === 'page') page.eventsPage = 1;
    const write = vi.fn(async () => {});
    const current = kind === 'action' ? page._action(write) : page._loadEvents();
    await Promise.resolve();
    const urls = vi.mocked(authFetch).mock.calls.map(call => String(call[0]));
    expect(urls.filter(url => url.includes('events?'))).toHaveLength(2);
    if (kind === 'tab') expect(urls[3]).toContain('status=resolved,closed');
    if (kind === 'page') expect(urls[3]).toContain('offset=50');
    const total = kind === 'page' ? 51 : 1;
    const stats = { total, open: total, investigating: 0, handled: 0, resolved: 0, closed: 0 };
    finish[3](response({ items: [{ id: 'new' }], total }));
    finish[4](response(stats)); finish[5](response({ value: 'new' }));
    await current;
    finish[0](response({ items: [{ id: 'old' }], total: 2 }));
    finish[1](response({ open: 2 })); finish[2](response({ value: 'old' }));
    await old;
    expect(page.events).toEqual([{ id: 'new' }]);
    expect(page.eventsTotal).toBe(total);
    expect(page.stats).toEqual(stats);
    expect(page.mttr).toEqual({ value: 'new' });
    expect(page.retryLoading).toBe(false);
    expect(write).toHaveBeenCalledTimes(kind === 'action' ? 1 : 0);
  });
  it('ignores an older failure while latest GET is pending', async () => {
    const page = new EventManagementPage() as any;
    const finish: Array<(r: Response) => void> = [];
    vi.mocked(authFetch).mockImplementation(() => new Promise(resolve => finish.push(resolve)));
    const old = page._loadEvents();
    const current = page._loadEvents();
    finish[0](response({}, false)); finish[1](response({})); finish[2](response({}));
    await old;
    expect(page.loadError).toBeNull();
    expect(page.retryLoading).toBe(true);
    finish[3](response({ items: [], total: 0 })); finish[4](response({})); finish[5](response({}));
    await current;
    expect(page.retryLoading).toBe(false);
  });
  it('clears aggregate rows, counts, pagination and scroll on MTTR 403 while the other reads are pending', async () => {
    const page = new EventManagementPage() as any;
    const row = { id: 'previous' };
    const stats = { total: 120, open: 0, investigating: 0, handled: 0, resolved: 0, closed: 0 };
    page.activeListTab = 'other';
    page.events = [row];
    page.eventsPage = 1;
    page.eventsTotal = 120;
    page.stats = stats;
    page.mttr = { avg_mttr_minutes: 20 };
    page.listPosition = { key: page.listPositionKey, mainTop: 960, listTop: 0 };
    let finishList!: (value: Response) => void;
    let finishStats!: (value: Response) => void;
    vi.mocked(authFetch)
      .mockImplementationOnce(() => new Promise(resolve => { finishList = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { finishStats = resolve; }))
      .mockResolvedValueOnce({ ...response({}, false), status: 403 });

    const pending = page._loadEvents();
    await vi.waitFor(() => expect(page.loadError).toBe('无权访问事件'));
    expect(page.events).toEqual([]);
    expect(page.eventsTotal).toBeNull();
    expect(page.eventsPage).toBe(0);
    expect(page.stats).toBeNull();
    expect(page.mttr).toBeNull();
    expect(page.listPosition).toBeUndefined();
    expect(page.retryLoading).toBe(false);

    vi.mocked(authFetch).mockResolvedValueOnce(response({ items: [{ id: 'restored' }], total: 120 }))
      .mockResolvedValueOnce(response(stats)).mockResolvedValueOnce(response(null));
    await page._loadEvents();
    expect(vi.mocked(authFetch).mock.calls[3][0]).toContain('offset=0&status=other');
    finishList(response({ items: [row], total: 120 }));
    finishStats(response(stats));
    await pending;
    expect(page.events).toEqual([{ id: 'restored' }]);
    expect(page.loadError).toBeNull();
    expect(page.listPosition).toBeUndefined();
  });
  it('keeps the successful aggregate list and statistics when only MTTR returns 503', async () => {
    const page = new EventManagementPage() as any;
    const rows = [{ id: 'valid' }];
    const stats = { total: 1, open: 0, investigating: 0, handled: 0, resolved: 1, closed: 0, avg_resolution_time: 12 };
    vi.mocked(authFetch).mockResolvedValueOnce(response({ items: rows, total: 1 }))
      .mockResolvedValueOnce(response(stats)).mockResolvedValueOnce(response({}, false));
    await page._loadEvents();
    expect(page.events).toEqual(rows);
    expect(page.stats).toEqual(stats);
    expect(page.mttr).toBeNull();
    expect(page.loadError).toBeNull();
    expect(page.statsError).toBe(false);
  });
  it.each([{ items: [] }, { items: [{ id: '1', title: 'recovered', severity: 'warning', status: 'open' }] }])('renders the actual list result after successful retry %j', async ({ items }) => {
    vi.mocked(authFetch).mockResolvedValue(response({}, false));
    const page = new EventManagementPage() as any;
    document.body.append(page);
    await new Promise(resolve => setTimeout(resolve, 0));
    await page.updateComplete;
    expect(page.shadowRoot.textContent).toContain('重试加载');
    expect(page.shadowRoot.textContent).not.toContain('系统运行正常');
    expect(page.shadowRoot.textContent).not.toContain('暂无活跃事件');
    vi.mocked(authFetch).mockResolvedValue(response({ items, total: items.length }));
    await page._loadEvents(); await page.updateComplete;
    expect(page.shadowRoot.textContent).not.toContain('加载失败:');
    expect(page.shadowRoot.textContent).not.toContain('系统运行正常');
    expect(page.shadowRoot.textContent.includes('暂无活跃事件')).toBe(items.length === 0);
    if (items.length) expect(page.shadowRoot.textContent).toContain('recovered');
  });
});

describe('current-page event filter counts', () => {
  afterEach(() => { document.body.replaceChildren(); vi.mocked(authFetch).mockReset(); });

  it('counts only the displayed rows and retains the server total when paging from zero matches', async () => {
    const firstPage = Array.from({ length: 50 }, (_, index) => ({
      id: index + 2, title: `事件 ${index + 2}`, severity: 'warning', status: 'open',
    }));
    const secondPage = [{ id: 1, title: '磁盘告警', severity: 'critical', status: 'open' }];
    const api = vi.mocked(authFetch);
    const listRequests: string[] = [];
    api.mockImplementation(async url => {
      const path = String(url);
      if (!path.includes('/alerts/events?')) return Response.json({});
      listRequests.push(path);
      if (path.includes('severity=warning') && path.includes('keyword=')) return Response.json({ items: [], total: 0 });
      const items = path.includes('offset=50') ? secondPage : firstPage;
      return Response.json({ items, total: 51 });
    });

    const page = new EventManagementPage();
    document.body.append(page);
    const root = page.shadowRoot!;
    const summary = () => root.querySelector('.event-list-info[role="status"]')?.textContent?.replace(/\s+/g, ' ').trim();
    await vi.waitFor(() => expect(summary()).toBe('本页命中 50 条 · 当前状态可见事件共 51 条'));

    const search = root.querySelector<HTMLInputElement>('[aria-label="搜索全部可见事件"]')!;
    search.value = '磁盘';
    search.dispatchEvent(new Event('input'));
    await page.updateComplete;
    expect(summary()).toBe('本页命中 0 条 · 当前状态可见事件共 51 条');
    expect(root.textContent).toContain('暂无匹配的事件');

    root.querySelector<HTMLButtonElement>('.pagination button:last-child')!.click();
    await vi.waitFor(() => expect(summary()).toBe('本页命中 1 条 · 当前状态可见事件共 51 条'));
    expect(root.querySelectorAll('.event-item')).toHaveLength(1);

    const severity = root.querySelector<HTMLSelectElement>('[aria-label="严重度筛选"]')!;
    severity.value = 'warning';
    severity.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(summary()).toBe('本页命中 0 条 · 当前状态可见事件共 0 条'));
    expect(listRequests).toEqual([
      '/api/alerts/events?limit=50&offset=0&status=open,investigating,handled',
      '/api/alerts/events?limit=50&offset=50&keyword=%E7%A3%81%E7%9B%98&status=open,investigating,handled',
      '/api/alerts/events?limit=50&offset=0&severity=warning&keyword=%E7%A3%81%E7%9B%98&status=open,investigating,handled',
    ]);
  });
});
