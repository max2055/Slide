import { describe, expect, it, vi, beforeEach } from 'vitest';
import { createMessageProjection } from '../../../../../packages/agent-core/src/message-projection.ts';
import { applyInvestigationEvent, investigationMessages, investigationRunMessages, InvestigationsController } from './investigations.ts';
import { InvestigationApiError, investigationApi, type InvestigationSnapshot } from './investigation-api.ts';
vi.mock('./investigation-api.ts', async importOriginal => ({ ...await importOriginal<object>(), investigationApi: vi.fn() }));
const api = vi.mocked(investigationApi);
const snapshot = (): InvestigationSnapshot => ({ investigationId: 'one', watermark: 0, documents: [], metadata: { version: 1, lifecycle: 'open', problemStatus: 'unconfirmed' },
  runs: [{ requestId: 'req', runId: 'run', state: 'running', resolution: 'known' }], projection: { runs: { run: createMessageProjection('run') }, documents: [] }, evidenceIds: [], truncated: false, nextBefore: null });
const event = (sequence: number, state = 'cancelled') => ({ schemaVersion: 1, investigationId: 'one', sequence, runId: 'run', type: 'run.terminal', occurredAt: new Date().toISOString(), payload: { state } }) as any;
beforeEach(() => { api.mockReset(); });
describe('investigation observation and authority', () => {
  it('deduplicates durable events, rejects gaps and never changes terminal outcome', () => {
    const initial = snapshot(), terminal = applyInvestigationEvent(initial, event(1));
    expect(initial.runs[0].state).toBe('running');
    expect(applyInvestigationEvent(terminal, event(1))).toBe(terminal);
    expect(() => applyInvestigationEvent(terminal, event(3))).toThrow('REPLAY_REQUIRED');
    expect(applyInvestigationEvent(terminal, event(2, 'completed')).runs[0].state).toBe('cancelled');
  });
  it('late Parts after terminal cannot replace visible text', () => {
    let value = snapshot();
    value.projection.runs.run.parts = [{ messageId: 'm', part: { id: 'p', type: 'text', text: 'before', source: 'fact', status: 'partial' } }];
    value = applyInvestigationEvent(value, event(1));
    const late = { schemaVersion: 1, investigationId: 'one', sequence: 2, runId: 'run', type: 'parts.operation', payload: {
      version: 1, runId: 'run', sequence: 1, attempt: 1, operations: [{ type: 'text.append', messageId: 'm', partId: 'p', text: 'late' }] } } as any;
    expect(applyInvestigationEvent(value, late).projection.runs.run.parts[0].part).toMatchObject({ text: 'before' });
  });
  it('revocation invalidates in-flight detail/list responses and drops sensitive caches', async () => {
    let release!: (v: unknown) => void;
    api.mockImplementation(() => new Promise(resolve => release = resolve));
    const c = new InvestigationsController(() => {}, null);
    c.snapshot = snapshot(); c.history = [{ id: 'sensitive' }];
    const pending = c.loadList(); c.clearSensitive();
    release({ items: [{ title: 'secret' }], authorizedCounts: { total: 1 }, nextCursor: null }); await pending;
    expect(c.list.items).toEqual([]); expect(c.snapshot).toBeNull(); expect(c.history).toEqual([]);
  });
  it('a late old investigation read cannot replace the newly selected investigation', async () => {
    const releases: Array<(v: any) => void> = [];
    api.mockImplementation(() => new Promise(resolve => releases.push(resolve)));
    const c = new InvestigationsController(() => {}, null);
    const one = c.select('one'), two = c.select('two');
    releases[3]({ id: 'two' }); releases[4]({ documents: [], nextBefore: null }); releases[5]({ items: [], nextBefore: null }); await two;
    releases[0]({ id: 'one' }); releases[1]({ documents: [], nextBefore: null }); releases[2]({ items: [], nextBefore: null }); await one;
    expect(c.detail?.id).toBe('two');
  });
  it('ambiguous acceptance reuses the key and forbids a different request', async () => {
    api.mockRejectedValue(new InvestigationApiError(503, 'INVESTIGATION_QUEUE_UNAVAILABLE'));
    const c = new InvestigationsController(() => {}, null);
    const body = { title: 'one', goal: 'goal', profileId: 'ops', subject: { kind: 'resource', resource: { type: 'instance', id: 1 } }, resourceRefs: [{ type: 'instance', id: 1, role: 'primary' }] } as any;
    await c.create(body); await c.create(body); await c.create({ ...body, goal: 'different' });
    expect(api).toHaveBeenCalledTimes(2);
    expect(api.mock.calls[0][1]?.headers).toEqual(api.mock.calls[1][1]?.headers);
    expect(c.error).toContain('上一请求');
  });
  it('HTTP revocation clears content instead of retaining a stale result', async () => {
    api.mockRejectedValue(new InvestigationApiError(404, 'INVESTIGATION_NOT_FOUND'));
    const c = new InvestigationsController(() => {}, null);
    c.history = [{ id: 'sensitive' }]; await c.select('one');
    expect(c.forbidden).toBe(true); expect(c.history).toEqual([]);
  });
});

it('terminal Parts persisted frames cannot introduce a late fact', () => {
  const value = applyInvestigationEvent(snapshot(), event(1));
  const late = { schemaVersion: 1, investigationId: 'one', sequence: 2, runId: 'run', type: 'parts.operation', payload: {
    version: 1, runId: 'run', sequence: 2, attempt: 0, operations: [{ type: 'parts.persisted', documents: [{ id: 'late', role: 'assistant', parts: [] }] }] } } as any;
  expect(applyInvestigationEvent(value, late).documents).toEqual([]);
});
it('clearing authority also clears loading indicators and connection state', () => {
  const c = new InvestigationsController(() => {}, null);
  c.loading = c.detailLoading = c.online = true; c.clearSensitive();
  expect([c.loading, c.detailLoading, c.online]).toEqual([false, false, false]);
});
it('operator rejection preserves authorized read content and disables operations', async () => {
  api.mockRejectedValue(new InvestigationApiError(403, 'INVESTIGATION_OPERATION_FORBIDDEN'));
  const c = new InvestigationsController(() => {}, null);
  c.detail = { id: 'one', version: 1 } as any; c.history = [{ id: 'authorized' }];
  await c.continue('viewer');
  expect(c.operationForbidden).toBe(true); expect(c.history).toEqual([{ id: 'authorized' }]);
});
it('acceptance retry preserves the original body after the observed version changes', async () => {
  api.mockRejectedValue(new InvestigationApiError(503, 'INVESTIGATION_QUEUE_UNAVAILABLE'));
  const c = new InvestigationsController(() => {}, null);
  c.detail = { id: 'one', version: 1 } as any;
  await c.continue('original'); c.detail.version = 2;
  await c.retryPending();
  expect(api.mock.calls[1][1]?.body).toBe(api.mock.calls[0][1]?.body);
  expect(api.mock.calls[1][1]?.headers).toEqual(api.mock.calls[0][1]?.headers);
});
it('coalesced refresh services the newly selected investigation after an old read ends', async () => {
  const c = new InvestigationsController(() => {}, null);
  const releases: Array<(v: any) => void> = [];
  api.mockImplementation(() => new Promise(resolve => releases.push(resolve)));
  (c as any).id = 'one';
  const old = (c as any).refreshFacts();
  (c as any).generation++; (c as any).id = 'two';
  const next = (c as any).refreshFacts();
  releases[0]({ id: 'one' }); releases[1]({ items: [], nextBefore: null }); releases[2]({ documents: [], nextBefore: null });
  await vi.waitFor(() => expect(api.mock.calls.length).toBe(6));
  expect(api.mock.calls[3][0]).toBe('/two');
  releases[3]({ id: 'two' }); releases[4]({ items: [], nextBefore: null }); releases[5]({ documents: [], nextBefore: null });
  await Promise.all([old, next]); expect(c.detail?.id).toBe('two');
});
it('overlapping history and snapshots preserve canonical order and IDs', () => {
  const value = snapshot();
  value.documents = ['older', 'middle', 'latest'].map(id => ({ id, role: 'user', parts: [], legacy: { id, role: 'user', content: id } })) as any;
  expect(investigationMessages(value, [{ id: 'middle' }, { id: 'latest' }]).map(m => m.id)).toEqual(['older', 'middle', 'latest']);
  expect(investigationMessages(value, [{ id: 'before' }, { id: 'middle' }, { id: 'latest' }, { id: 'newer' }]).map(m => m.id)).toEqual(['before', 'older', 'middle', 'latest', 'newer']);
});
it('uses the persisted turn link to include just the legacy prompt for a selected Run', () => {
  const value = snapshot();
  value.documents = [
    { id: 'earlier-prompt', role: 'user', runId: 'legacy_run_earlier', turnId: 'legacy_turn_earlier' },
    { id: 'earlier-answer', role: 'assistant', runId: 'earlier-run', turnId: 'earlier-prompt' },
    { id: 'prompt', role: 'user', runId: 'legacy_run_prompt', turnId: 'legacy_turn_prompt' },
    { id: 'answer', role: 'assistant', runId: 'run', turnId: 'prompt' },
  ].map(doc => ({ ...doc, version: 1, source: 'fact', status: 'completed', durable: { kind: 'mysql', reference: doc.id },
    parts: [], legacy: { id: doc.id, role: doc.role, content: doc.id } })) as InvestigationSnapshot['documents'];
  value.projection.runs.run.parts = [{ messageId: 'stream-answer', factMessageId: 'answer',
    part: { id: 'answer-text', type: 'text', text: 'answer', source: 'fact', status: 'partial' } }];
  const timeline = investigationMessages(value);
  expect(investigationRunMessages(timeline, 'run').map(m => m.id)).toEqual(['prompt', 'answer']);
  expect(investigationRunMessages(timeline, 'earlier-run').map(m => m.id)).toEqual(['earlier-prompt', 'earlier-answer']);
  expect(investigationRunMessages(timeline, 'missing-run')).toEqual([]);
});
it('an older concurrent result page cannot duplicate versions or rewind a cursor', async () => {
  const releases: Array<(v: any) => void> = [];
  api.mockImplementation(() => new Promise(resolve => releases.push(resolve)));
  const c = new InvestigationsController(() => {}, null);
  c.results = { items: [{ id: 'latest' }], nextBefore: 'page1' } as any;
  const first = c.loadResults(), duplicate = c.loadResults();
  releases[0]({ items: [{ id: 'old' }], nextBefore: 'page2' }); await first;
  const next = c.loadResults(); releases[2]({ items: [{ id: 'oldest' }], nextBefore: null }); await next;
  releases[1]({ items: [{ id: 'old' }], nextBefore: 'page2' }); await duplicate;
  expect(c.results.items.map(r => r.id)).toEqual(['latest', 'old', 'oldest']); expect(c.results.nextBefore).toBeNull();
});
it('switching selection during a submission does not leave the new view permanently busy', async () => {
  let release!: (v: any) => void;
  api.mockImplementation((_path, options) => options?.method === 'POST' ? new Promise(resolve => release = resolve) :
    Promise.resolve(_path.endsWith('/facts') ? { documents: [], nextBefore: null } : _path.endsWith('/results') ? { items: [], nextBefore: null } : { id: 'two' }) as any);
  const c = new InvestigationsController(() => {}, null);
  const pending = c.create({ title: 'one' } as any, false);
  await c.select('two'); release({ id: 'one' }); await pending;
  expect(c.busy).toBe(false); expect(c.detail?.id).toBe('two');
});

it('switching away frees a pending reopen and its late success leaves the new POST busy (#1122)', async () => {
  let releaseReopen!: (value: unknown) => void;
  let releaseSubmission!: (value: unknown) => void;
  api.mockImplementation((path, options) => {
    if (options?.method === 'PATCH') return new Promise(resolve => releaseReopen = resolve);
    if (options?.method === 'POST') return new Promise(resolve => releaseSubmission = resolve);
    return Promise.resolve(path.endsWith('/facts') ? { documents: [], nextBefore: null }
      : path.endsWith('/results') ? { items: [], nextBefore: null }
      : path === '/one' ? { id: 'one', version: 2, lifecycle: 'closed' } : { id: 'two', version: 3 });
  });

  const c = new InvestigationsController(() => {}, null);
  await c.select('one');
  const reopening = c.reopen();
  expect(c.busy).toBe(true);
  c.deselect();
  expect(c.busy).toBe(false);
  await c.select('two');
  const submission = c.continue('继续调查另一条记录');
  expect(api.mock.calls.at(-1)).toEqual(['/two/runs', expect.objectContaining({ method: 'POST' })]);
  expect(c.busy).toBe(true);

  releaseReopen({ id: 'one', version: 3, lifecycle: 'open' });
  await reopening;
  expect(c.busy).toBe(true);
  expect(c.detail?.id).toBe('two');
  releaseSubmission({ requestId: 'second-request' });
  await submission;
  expect(c.busy).toBe(false);
});

it('a previous reopen rejection leaves the new POST and its unknown receipt protected (#1122)', async () => {
  let rejectReopen!: (error: Error) => void;
  let rejectSubmission!: (error: Error) => void;
  api.mockImplementation((path, options) => {
    if (options?.method === 'PATCH') return new Promise((_resolve, reject) => rejectReopen = reject);
    if (options?.method === 'POST') return new Promise((_resolve, reject) => rejectSubmission = reject);
    return Promise.resolve(path.endsWith('/facts') ? { documents: [], nextBefore: null }
      : path.endsWith('/results') ? { items: [], nextBefore: null }
      : { id: path.slice(1), version: 3, lifecycle: path === '/one' ? 'closed' : 'open' });
  });

  const c = new InvestigationsController(() => {}, null);
  await c.select('one');
  const reopening = c.reopen();
  await c.select('one');
  expect(c.busy).toBe(true);
  await c.select('two');
  const submission = c.continue('继续调查另一条记录');
  expect(api.mock.calls.at(-1)).toEqual(['/two/runs', expect.objectContaining({ method: 'POST' })]);

  rejectReopen(new InvestigationApiError(404, 'INVESTIGATION_NOT_FOUND'));
  await reopening;
  expect(c.busy).toBe(true);
  expect(c.detail?.id).toBe('two');
  expect(c.error).toBe('');
  expect(c.forbidden).toBe(false);

  // Selection does not release a normal admission request or its unknown receipt.
  await c.select('three');
  expect(c.busy).toBe(true);
  rejectSubmission(new InvestigationApiError(503, 'INVESTIGATION_QUEUE_UNAVAILABLE'));
  await submission;
  expect(c.busy).toBe(false);
  expect(c.acceptanceUnknown).toBe(true);
  await c.continue('尝试在另一条调查提交');
  expect(api.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1);
});

function observationClient(receive: (callback: (event: any) => void) => void) {
  return { observeInvestigation: (_id: string, callback: (event: any) => void) => { receive(callback); return () => {}; } } as any;
}
function pageDocument(id: string) { return { id, role: 'user', parts: [], legacy: { id, role: 'user', content: id } }; }

it.each(['initial', 'reconnect'])('%s snapshot keeps a legitimate delayed history page', async phase => {
  let receive!: (event: any) => void;
  let release!: (page: any) => void;
  api.mockImplementation(path => Promise.resolve(path.endsWith('/facts') ? { documents: [pageDocument('latest')], nextBefore: 'old-page' }
    : path.endsWith('/results') ? { items: [], nextBefore: null } : { id: 'one' }) as any);
  const c = new InvestigationsController(() => {}, observationClient(callback => receive = callback));
  await c.select('one');
  if (phase === 'reconnect') {
    receive({ type: 'investigation.disconnected' });
    receive({ ...snapshot(), type: 'investigation.snapshot' });
    await vi.waitFor(() => expect(c.detail?.id).toBe('one'));
  }
  api.mockImplementation(path => path.includes('before=') ? new Promise(resolve => release = resolve)
    : Promise.resolve(path.endsWith('/facts') ? { documents: [pageDocument('latest')], nextBefore: 'old-page' }
      : path.endsWith('/results') ? { items: [], nextBefore: null } : { id: 'one' }) as any);
  const oldPage = c.loadHistory();
  receive({ ...snapshot(), type: 'investigation.snapshot' });
  await vi.waitFor(() => expect(c.online).toBe(true));
  release({ documents: [pageDocument('oldest')], nextBefore: null }); await oldPage;
  expect(c.history.map(m => m.id)).toEqual(['oldest', 'latest']); expect(c.historyBefore).toBeNull();
});

it.each(['revocation', 'disconnect', 'selection', 'dispose'])('%s rejects a delayed old history/result page', async action => {
  let receive!: (event: any) => void;
  const releases: Array<(page: any) => void> = [];
  api.mockImplementation(path => path.includes('before=') ? new Promise(resolve => releases.push(resolve))
    : Promise.resolve(path.endsWith('/facts') ? { documents: [pageDocument('latest')], nextBefore: 'old-page' }
      : path.endsWith('/results') ? { items: [{ id: 'latest-result' }], nextBefore: '20' } : { id: 'one' }) as any);
  const c = new InvestigationsController(() => {}, observationClient(callback => receive = callback));
  await c.select('one'); const history = c.loadHistory(), results = c.loadResults();
  if (action === 'selection') await c.select('two');
  else if (action === 'dispose') c.dispose();
  else receive({ type: 'investigation.disconnected', revoked: action === 'revocation' });
  releases[0]({ documents: [pageDocument('sensitive-old')], nextBefore: null });
  releases[1]({ items: [{ id: 'sensitive-result' }], nextBefore: null });
  await Promise.all([history, results]);
  expect(c.history.map(m => m.id)).not.toContain('sensitive-old');
  expect(c.results.items.map(r => r.id)).not.toContain('sensitive-result');
});

it('authorized snapshots preserve loaded result versions and their pagination cursor', async () => {
  let receive!: (event: any) => void;
  api.mockImplementation(path => Promise.resolve(path.endsWith('/facts') ? { documents: [], nextBefore: null }
    : path.endsWith('/results') ? { items: [{ id: 'newest' }], nextBefore: '20' } : { id: 'one' }) as any);
  const c = new InvestigationsController(() => {}, observationClient(callback => receive = callback));
  await c.select('one'); c.results = { items: [{ id: 'newest' }, { id: 'oldest' }], nextBefore: null } as any;
  receive({ ...snapshot(), type: 'investigation.snapshot' });
  await (c as any).refreshing;
  expect(c.results.items.map(r => r.id)).toEqual(['newest', 'oldest']);
  expect(c.results.nextBefore).toBeNull();
});

function partialController() {
  const c = new InvestigationsController(() => {}, null);
  (c as any).id = 'one';
  c.detail = { id: 'one', version: 3, derivedRunState: 'partial' } as any;
  c.snapshot = snapshot(); c.snapshot.metadata.version = 3;
  c.snapshot.runs = [{ requestId: 'latest-request', runId: 'latest-run', state: 'partial', resolution: 'known' }];
  c.results = { items: [{ requestId: 'latest-request', runId: 'latest-run', version: 4 },
    { requestId: 'old-request', runId: 'old-run', version: 1 }], nextBefore: null } as any;
  return c;
}
it('explicit partial continuation binds the latest result and retries the identical request', async () => {
  api.mockRejectedValue(new InvestigationApiError(503, 'INVESTIGATION_QUEUE_UNAVAILABLE'));
  const c = partialController(); await c.continue('继续核对');
  expect(JSON.parse(api.mock.calls[0][1]!.body as string)).toEqual({ message: '继续核对', expectedVersion: 3,
    continuationOf: { requestId: 'latest-request', runId: 'latest-run', resultVersion: 4 } });
  c.results.items[0].version = 5; c.detail!.version = 4; await c.retryPending();
  expect(api.mock.calls[1][1]?.body).toBe(api.mock.calls[0][1]?.body);
  expect(api.mock.calls[1][1]?.headers).toEqual(api.mock.calls[0][1]?.headers);
});
it.each(['unknown', 'resolution', 'missing', 'mismatch', 'stale', 'active'])('%s cannot submit a partial successor', async kind => {
  const c = partialController();
  if (kind === 'unknown') c.detail!.derivedRunState = 'unknown';
  if (kind === 'resolution') c.snapshot!.runs[0].resolution = 'outcome_unknown';
  if (kind === 'missing') c.results.items = [];
  if (kind === 'mismatch') c.results.items[0].runId = 'different';
  if (kind === 'stale') c.snapshot!.metadata.version = 2;
  if (kind === 'active') c.detail!.activeRequestId = 'in-flight';
  await c.continue('不应发送'); expect(api).not.toHaveBeenCalled();
});
it('ordinary completed continuation keeps its original payload', async () => {
  api.mockRejectedValue(new InvestigationApiError(503, 'INVESTIGATION_QUEUE_UNAVAILABLE'));
  const c = partialController(); c.detail!.derivedRunState = 'completed'; await c.continue('新目标');
  expect(JSON.parse(api.mock.calls[0][1]!.body as string)).toEqual({ message: '新目标', expectedVersion: 3 });
});

it('blocks continuation while confirmed scope facts are being refreshed',async()=>{
 const c=new InvestigationsController(()=>{},null);(c as any).detail={id:'one',version:2};(c as any).id='one';
 let done!:()=>void;vi.spyOn(c,'refreshFacts').mockImplementation(()=>new Promise(r=>done=r));
 const pending=c.refreshAfterWorkflow();expect(c.continuationUnavailable).toBe(true);await c.continue('new scope');expect(api).not.toHaveBeenCalled();
 done();await pending;expect(c.continuationUnavailable).toBe(false);
});

it('disconnect discards queued refreshAgain and never republishes sensitive content while offline (#1162)', async () => {
  let receive!: (event: any) => void;
  const releases: Array<(v: any) => void> = [];
  api.mockImplementation(path => {
    if (api.mock.calls.length <= 3) {
      return Promise.resolve(path.endsWith('/facts') ? { documents: [], nextBefore: null }
        : path.endsWith('/results') ? { items: [], nextBefore: null } : { id: 'one', version: 1, title: '初始调查' }) as any;
    }
    return new Promise(resolve => releases.push(resolve));
  });
  const c = new InvestigationsController(() => {}, observationClient(callback => receive = callback));
  await c.select('one');
  // Snapshot starts an HTTP refresh; a stream event queues refreshAgain before WS drops.
  receive({ ...snapshot(), type: 'investigation.snapshot' });
  await vi.waitFor(() => expect(releases.length).toBe(3));
  receive({
    type: 'investigation.event',
    event: { investigationId: 'one', sequence: 1, type: 'investigation.changed', payload: { version: 2, lifecycle: 'open', problemStatus: 'unconfirmed' } },
  });
  receive({ type: 'investigation.disconnected', revoked: false });
  expect(c.online).toBe(false);
  expect(c.detail).toBeNull();
  expect(c.snapshot).toBeNull();

  // Releasing the pre-disconnect in-flight HTTP response must NOT launch a second offline fetch or republish detail.
  const callsAtDisconnect = api.mock.calls.length;
  releases[0]({ id: 'one', version: 2, title: '离线泄漏标题' });
  releases[1]({ items: [], nextBefore: null });
  releases[2]({ documents: [], nextBefore: null });
  await (c as any).refreshing;
  expect(api.mock.calls.length).toBe(callsAtDisconnect);
  expect(c.online).toBe(false);
  expect(c.detail).toBeNull();

  // Only a fresh authorized snapshot restores content.
  api.mockImplementation(path => Promise.resolve(path.endsWith('/facts') ? { documents: [], nextBefore: null }
    : path.endsWith('/results') ? { items: [], nextBefore: null } : { id: 'one', version: 2, title: '重连恢复标题' }) as any);
  receive({ ...snapshot(), watermark: 2, type: 'investigation.snapshot' });
  await (c as any).refreshing;
  expect(c.online).toBe(true);
  expect(c.detail?.title).toBe('重连恢复标题');
});
