import { describe, expect, it, vi, beforeEach } from 'vitest';
import { createMessageProjection } from '../../../../../packages/agent-core/src/message-projection.ts';
import { applyInvestigationEvent, investigationMessages, investigationRunMessages, InvestigationsController } from './investigations.ts';
import { InvestigationApiError, investigationApi, type InvestigationSnapshot } from './investigation-api.ts';
import { deferred } from '../../../testing/test-harness.ts';

vi.mock('./investigation-api.ts', async orig => ({ ...await orig<object>(), investigationApi: vi.fn() }));
const api = vi.mocked(investigationApi);

const snapshot = (): InvestigationSnapshot => ({
  investigationId: 'one', watermark: 0, documents: [],
  metadata: { version: 1, lifecycle: 'open', problemStatus: 'unconfirmed' },
  runs: [{ requestId: 'req', runId: 'run', state: 'running', resolution: 'known' }],
  projection: { runs: { run: createMessageProjection('run') }, documents: [] },
  evidenceIds: [], truncated: false, nextBefore: null,
});
const event = (sequence: number, state = 'cancelled') =>
  ({ schemaVersion: 1, investigationId: 'one', sequence, runId: 'run', type: 'run.terminal', occurredAt: new Date().toISOString(), payload: { state } }) as any;
const obsClient = (onCb: (cb: (e: any) => void) => void) => ({ observeInvestigation: (_id: string, cb: (e: any) => void) => { onCb(cb); return () => {}; } }) as any;
const pageDoc = (id: string) => ({ id, role: 'user', parts: [{ id: `${id}/part/0`, type: 'text', text: id, source: 'fact', status: 'completed', durable: { kind: 'mysql', reference: id } }] });
const routeBasic = (path: string, extra: Record<string, unknown> = {}) =>
  Promise.resolve(path.endsWith('/facts') ? { documents: [], nextBefore: null } : path.endsWith('/results') ? { items: [], nextBefore: null } : { id: path.slice(1), ...extra }) as any;

function partialController() {
  const c = new InvestigationsController(() => {}, null);
  (c as any).id = 'one';
  c.detail = { id: 'one', version: 3, derivedRunState: 'partial' } as any;
  c.snapshot = snapshot(); c.snapshot.metadata.version = 3;
  c.snapshot.runs = [{ requestId: 'latest-request', runId: 'latest-run', state: 'partial', resolution: 'known' }];
  c.results = { items: [{ requestId: 'latest-request', runId: 'latest-run', version: 4 }, { requestId: 'old-request', runId: 'old-run', version: 1 }], nextBefore: null } as any;
  return c;
}

beforeEach(() => { api.mockReset(); });

describe('investigation observation, authority, and timeline', () => {
  it('enforces event ordering, terminal immutability, late Parts rejection, and canonical message merging', () => {
    const initial = snapshot(), terminal = applyInvestigationEvent(initial, event(1));
    expect(initial.runs[0].state).toBe('running');
    expect(applyInvestigationEvent(terminal, event(1))).toBe(terminal);
    expect(() => applyInvestigationEvent(terminal, event(3))).toThrow('REPLAY_REQUIRED');
    expect(applyInvestigationEvent(terminal, event(2, 'completed')).runs[0].state).toBe('cancelled');

    let v = snapshot();
    v.projection.runs.run.parts = [{ messageId: 'm', part: { id: 'p', type: 'text', text: 'before', source: 'fact', status: 'partial' } }];
    v = applyInvestigationEvent(v, event(1));
    const lateText = { schemaVersion: 1, investigationId: 'one', sequence: 2, runId: 'run', type: 'parts.operation', payload: { version: 1, runId: 'run', sequence: 1, attempt: 1, operations: [{ type: 'text.append', messageId: 'm', partId: 'p', text: 'late' }] } } as any;
    expect(applyInvestigationEvent(v, lateText).projection.runs.run.parts[0].part).toMatchObject({ text: 'before' });
    const lateDoc = { schemaVersion: 1, investigationId: 'one', sequence: 2, runId: 'run', type: 'parts.operation', payload: { version: 1, runId: 'run', sequence: 2, attempt: 0, operations: [{ type: 'parts.persisted', documents: [{ id: 'late', role: 'assistant', parts: [] }] }] } } as any;
    expect(applyInvestigationEvent(terminal, lateDoc).documents).toEqual([]);

    // Overlapping history + snapshot order
    const s1 = snapshot();
    s1.documents = ['older', 'middle', 'latest'].map(pageDoc) as any;
    expect(investigationMessages(s1, [{ id: 'middle' }, { id: 'latest' }]).map(m => m.id)).toEqual(['older', 'middle', 'latest']);
    expect(investigationMessages(s1, [{ id: 'before' }, { id: 'middle' }, { id: 'latest' }, { id: 'newer' }]).map(m => m.id)).toEqual(['before', 'older', 'middle', 'latest', 'newer']);

    // Persisted turn link selects only the matching legacy prompt for a Run
    const s2 = snapshot();
    s2.documents = [
      { id: 'earlier-prompt', role: 'user', runId: 'legacy_run_earlier', turnId: 'legacy_turn_earlier' },
      { id: 'earlier-answer', role: 'assistant', runId: 'earlier-run', turnId: 'earlier-prompt' },
      { id: 'prompt', role: 'user', runId: 'legacy_run_prompt', turnId: 'legacy_turn_prompt' },
      { id: 'answer', role: 'assistant', runId: 'run', turnId: 'prompt' },
    ].map(d => ({ ...d, version: 1, source: 'fact', status: 'completed', durable: { kind: 'mysql', reference: d.id }, parts: [{ id: `${d.id}/part/0`, type: 'text', text: d.id, source: 'fact', status: 'completed', durable: { kind: 'mysql', reference: d.id } }] })) as InvestigationSnapshot['documents'];
    s2.projection.runs.run.parts = [{ messageId: 'stream-answer', factMessageId: 'answer', part: { id: 'answer-text', type: 'text', text: 'answer', source: 'fact', status: 'partial' } }];
    const tl = investigationMessages(s2);
    expect(investigationRunMessages(tl, 'run').map(m => m.id)).toEqual(['prompt', 'answer']);
    expect(investigationRunMessages(tl, 'earlier-run').map(m => m.id)).toEqual(['earlier-prompt', 'earlier-answer']);
    expect(investigationRunMessages(tl, 'missing-run')).toEqual([]);
  });

  it('handles revocation, stale selection, operator 403, ambiguous acceptance retry, coalesced refresh, and result pagination races', async () => {
    // Revocation drops in-flight reads, caches, and indicators
    const d1 = deferred<unknown>();
    api.mockImplementation(() => d1.promise);
    const c1 = new InvestigationsController(() => {}, null);
    c1.snapshot = snapshot(); c1.history = [{ id: 'sensitive' }]; c1.loading = c1.detailLoading = c1.online = true;
    const pending1 = c1.loadList(); c1.clearSensitive();
    expect([c1.loading, c1.detailLoading, c1.online]).toEqual([false, false, false]);
    d1.resolve({ items: [{ title: 'secret' }], authorizedCounts: { total: 1 }, nextCursor: null }); await pending1;
    expect([c1.list.items, c1.snapshot, c1.history]).toEqual([[], null, []]);

    // Late old investigation read ignored
    const rels: Array<(v: any) => void> = [];
    api.mockImplementation(() => new Promise(r => rels.push(r)));
    const c2 = new InvestigationsController(() => {}, null);
    const one = c2.select('one'), two = c2.select('two');
    rels[3]({ id: 'two' }); rels[4]({ documents: [], nextBefore: null }); rels[5]({ items: [], nextBefore: null }); await two;
    rels[0]({ id: 'one' }); rels[1]({ documents: [], nextBefore: null }); rels[2]({ items: [], nextBefore: null }); await one;
    expect(c2.detail?.id).toBe('two');

    // Ambiguous 503 create reuses key & forbids different body
    api.mockReset(); api.mockRejectedValue(new InvestigationApiError(503, 'INVESTIGATION_QUEUE_UNAVAILABLE'));
    const c3 = new InvestigationsController(() => {}, null);
    const body = { title: 'one', goal: 'goal', profileId: 'ops', subject: { kind: 'resource', resource: { type: 'instance', id: 1 } }, resourceRefs: [{ type: 'instance', id: 1, role: 'primary' }] } as any;
    await c3.create(body); await c3.create(body); await c3.create({ ...body, goal: 'different' });
    expect(api).toHaveBeenCalledTimes(2);
    expect(api.mock.calls[0][1]?.headers).toEqual(api.mock.calls[1][1]?.headers);
    expect(c3.error).toContain('上一请求');

    // 404 clears content; 403 operator rejection preserves read content
    api.mockRejectedValueOnce(new InvestigationApiError(404, 'INVESTIGATION_NOT_FOUND'));
    const c4 = new InvestigationsController(() => {}, null);
    c4.history = [{ id: 'sensitive' }]; await c4.select('one');
    expect([c4.forbidden, c4.history]).toEqual([true, []]);

    api.mockRejectedValueOnce(new InvestigationApiError(403, 'INVESTIGATION_OPERATION_FORBIDDEN'));
    const c5 = new InvestigationsController(() => {}, null);
    c5.detail = { id: 'one', version: 1 } as any; c5.history = [{ id: 'authorized' }];
    await c5.continue('viewer');
    expect([c5.operationForbidden, c5.history]).toEqual([true, [{ id: 'authorized' }]]);

    // Acceptance retry preserves original body after version bumps
    api.mockReset(); api.mockRejectedValue(new InvestigationApiError(503, 'INVESTIGATION_QUEUE_UNAVAILABLE'));
    const c6 = new InvestigationsController(() => {}, null);
    c6.detail = { id: 'one', version: 1 } as any;
    await c6.continue('original'); c6.detail.version = 2; await c6.retryPending();
    expect(api.mock.calls[1][1]?.body).toBe(api.mock.calls[0][1]?.body);
    expect(api.mock.calls[1][1]?.headers).toEqual(api.mock.calls[0][1]?.headers);

    // Coalesced refresh services newly selected investigation
    const r7: Array<(v: any) => void> = [];
    api.mockReset(); api.mockImplementation(() => new Promise(r => r7.push(r)));
    const c7 = new InvestigationsController(() => {}, null);
    (c7 as any).id = 'one';
    const oldR = (c7 as any).refreshFacts(); (c7 as any).generation++; (c7 as any).id = 'two';
    const nextR = (c7 as any).refreshFacts();
    r7[0]({ id: 'one' }); r7[1]({ items: [], nextBefore: null }); r7[2]({ documents: [], nextBefore: null });
    await vi.waitFor(() => expect(api.mock.calls.length).toBe(6));
    expect(api.mock.calls[3][0]).toBe('/two');
    r7[3]({ id: 'two' }); r7[4]({ items: [], nextBefore: null }); r7[5]({ documents: [], nextBefore: null });
    await Promise.all([oldR, nextR]); expect(c7.detail?.id).toBe('two');

    // Concurrent result page deduplication
    const r8: Array<(v: any) => void> = [];
    api.mockImplementation(() => new Promise(r => r8.push(r)));
    const c8 = new InvestigationsController(() => {}, null);
    c8.results = { items: [{ id: 'latest' }], nextBefore: 'page1' } as any;
    const f8 = c8.loadResults(), dup8 = c8.loadResults();
    r8[0]({ items: [{ id: 'old' }], nextBefore: 'page2' }); await f8;
    const n8 = c8.loadResults(); r8[2]({ items: [{ id: 'oldest' }], nextBefore: null }); await n8;
    r8[1]({ items: [{ id: 'old' }], nextBefore: 'page2' }); await dup8;
    expect(c8.results.items.map(r => r.id)).toEqual(['latest', 'old', 'oldest']);
    expect(c8.results.nextBefore).toBeNull();
  });

  it('isolates reopen vs POST busy states and protects unknown admission receipts (#1122)', async () => {
    // Switching selection during create doesn't leave new view busy
    const d0 = deferred<any>();
    api.mockImplementation((p, o) => o?.method === 'POST' ? d0.promise : routeBasic(p));
    const c0 = new InvestigationsController(() => {}, null);
    const p0 = c0.create({ title: 'one' } as any, false);
    await c0.select('two'); d0.resolve({ id: 'one' }); await p0;
    expect([c0.busy, c0.detail?.id]).toEqual([false, 'two']);

    // Switching away frees reopen; late reopen success leaves new POST busy
    const reopenD = deferred<unknown>(), subD = deferred<unknown>();
    api.mockImplementation((p, o) => o?.method === 'PATCH' ? reopenD.promise : o?.method === 'POST' ? subD.promise : routeBasic(p, { version: p === '/one' ? 2 : 3, lifecycle: p === '/one' ? 'closed' : 'open' }));
    const c1 = new InvestigationsController(() => {}, null);
    await c1.select('one');
    const reopening1 = c1.reopen(); expect(c1.busy).toBe(true);
    c1.deselect(); expect(c1.busy).toBe(false);
    await c1.select('two');
    const sub1 = c1.continue('继续调查另一条记录');
    expect(api.mock.calls.at(-1)).toEqual(['/two/runs', expect.objectContaining({ method: 'POST' })]);
    expect(c1.busy).toBe(true);
    reopenD.resolve({ id: 'one', version: 3, lifecycle: 'open' }); await reopening1;
    expect([c1.busy, c1.detail?.id]).toEqual([true, 'two']);
    subD.resolve({ requestId: 'second-request' }); await sub1;
    expect(c1.busy).toBe(false);

    // Previous reopen rejection leaves new POST & unknown receipt protected
    api.mockReset();
    const rejReopen = deferred<unknown>(), rejSub = deferred<unknown>();
    api.mockImplementation((p, o) => o?.method === 'PATCH' ? rejReopen.promise : o?.method === 'POST' ? rejSub.promise : routeBasic(p, { version: 3, lifecycle: p === '/one' ? 'closed' : 'open' }));
    const c2 = new InvestigationsController(() => {}, null);
    await c2.select('one');
    const reopening2 = c2.reopen();
    await c2.select('one'); expect(c2.busy).toBe(true);
    await c2.select('two');
    const sub2 = c2.continue('继续调查另一条记录');
    rejReopen.reject(new InvestigationApiError(404, 'INVESTIGATION_NOT_FOUND')); await reopening2;
    expect([c2.busy, c2.detail?.id, c2.error, c2.forbidden]).toEqual([true, 'two', '', false]);
    await c2.select('three'); expect(c2.busy).toBe(true);
    rejSub.reject(new InvestigationApiError(503, 'INVESTIGATION_QUEUE_UNAVAILABLE')); await sub2;
    expect([c2.busy, c2.acceptanceUnknown]).toEqual([false, true]);
    await c2.continue('尝试在另一条调查提交');
    expect(api.mock.calls.filter(([, o]) => o?.method === 'POST')).toHaveLength(1);
  });

  it.each(['initial', 'reconnect'])('%s snapshot keeps a legitimate delayed history page', async phase => {
    let receive!: (e: any) => void;
    const d = deferred<any>();
    const baseImpl = (p: string) => Promise.resolve(p.endsWith('/facts') ? { documents: [pageDoc('latest')], nextBefore: 'old-page' } : p.endsWith('/results') ? { items: [], nextBefore: null } : { id: 'one' }) as any;
    api.mockImplementation(baseImpl);
    const c = new InvestigationsController(() => {}, obsClient(cb => receive = cb));
    await c.select('one');
    if (phase === 'reconnect') {
      receive({ type: 'investigation.disconnected' });
      receive({ ...snapshot(), type: 'investigation.snapshot' });
      await vi.waitFor(() => expect(c.detail?.id).toBe('one'));
    }
    api.mockImplementation(p => p.includes('before=') ? d.promise : baseImpl(p));
    const oldPage = c.loadHistory();
    receive({ ...snapshot(), type: 'investigation.snapshot' });
    await vi.waitFor(() => expect(c.online).toBe(true));
    d.resolve({ documents: [pageDoc('oldest')], nextBefore: null }); await oldPage;
    expect([c.history.map(m => m.id), c.historyBefore]).toEqual([['oldest', 'latest'], null]);
  });

  it.each(['revocation', 'disconnect', 'selection', 'dispose'])('%s rejects a delayed old history/result page', async action => {
    let receive!: (e: any) => void;
    const rels: Array<(v: any) => void> = [];
    api.mockImplementation(p => p.includes('before=') ? new Promise(r => rels.push(r))
      : Promise.resolve(p.endsWith('/facts') ? { documents: [pageDoc('latest')], nextBefore: 'old-page' } : p.endsWith('/results') ? { items: [{ id: 'latest-result' }], nextBefore: '20' } : { id: 'one' }) as any);
    const c = new InvestigationsController(() => {}, obsClient(cb => receive = cb));
    await c.select('one'); const h = c.loadHistory(), r = c.loadResults();
    if (action === 'selection') await c.select('two');
    else if (action === 'dispose') c.dispose();
    else receive({ type: 'investigation.disconnected', revoked: action === 'revocation' });
    rels[0]({ documents: [pageDoc('sensitive-old')], nextBefore: null });
    rels[1]({ items: [{ id: 'sensitive-result' }], nextBefore: null });
    await Promise.all([h, r]);
    expect(c.history.map(m => m.id)).not.toContain('sensitive-old');
    expect(c.results.items.map(x => x.id)).not.toContain('sensitive-result');
  });

  it('preserves loaded result cursor on snapshot, guards partial/workflow continuations, and discards offline refreshAgain (#1162)', async () => {
    // Snapshot preserves loaded result versions
    let recv1!: (e: any) => void;
    api.mockImplementation(p => Promise.resolve(p.endsWith('/facts') ? { documents: [], nextBefore: null } : p.endsWith('/results') ? { items: [{ id: 'newest' }], nextBefore: '20' } : { id: 'one' }) as any);
    const c1 = new InvestigationsController(() => {}, obsClient(cb => recv1 = cb));
    await c1.select('one'); c1.results = { items: [{ id: 'newest' }, { id: 'oldest' }], nextBefore: null } as any;
    recv1({ ...snapshot(), type: 'investigation.snapshot' }); await (c1 as any).refreshing;
    expect([c1.results.items.map(r => r.id), c1.results.nextBefore]).toEqual([['newest', 'oldest'], null]);

    // Partial continuation binds latest result, retries identically, ordinary keeps original payload
    api.mockReset(); api.mockRejectedValue(new InvestigationApiError(503, 'INVESTIGATION_QUEUE_UNAVAILABLE'));
    const c2 = partialController(); await c2.continue('继续核对');
    expect(JSON.parse(api.mock.calls[0][1]!.body as string)).toEqual({ message: '继续核对', expectedVersion: 3, continuationOf: { requestId: 'latest-request', runId: 'latest-run', resultVersion: 4 } });
    c2.results.items[0].version = 5; c2.detail!.version = 4; await c2.retryPending();
    expect(api.mock.calls[1][1]?.body).toBe(api.mock.calls[0][1]?.body);
    expect(api.mock.calls[1][1]?.headers).toEqual(api.mock.calls[0][1]?.headers);

    api.mockReset(); api.mockRejectedValue(new InvestigationApiError(503, 'INVESTIGATION_QUEUE_UNAVAILABLE'));
    const c3 = partialController(); c3.detail!.derivedRunState = 'completed'; await c3.continue('新目标');
    expect(JSON.parse(api.mock.calls[0][1]!.body as string)).toEqual({ message: '新目标', expectedVersion: 3 });

    // Workflow refresh blocks continuation
    api.mockReset();
    const c4 = new InvestigationsController(() => {}, null); (c4 as any).detail = { id: 'one', version: 2 }; (c4 as any).id = 'one';
    const done4 = deferred<void>(); vi.spyOn(c4, 'refreshFacts').mockImplementation(() => done4.promise);
    const pend4 = c4.refreshAfterWorkflow(); expect(c4.continuationUnavailable).toBe(true);
    await c4.continue('new scope'); expect(api).not.toHaveBeenCalled();
    done4.resolve(); await pend4; expect(c4.continuationUnavailable).toBe(false);

    // Disconnect discards queued refreshAgain (#1162)
    let recv5!: (e: any) => void;
    const rels5: Array<(v: any) => void> = [];
    api.mockReset();
    api.mockImplementation(p => api.mock.calls.length <= 3 ? routeBasic(p, { version: 1, title: '初始调查' }) : new Promise(r => rels5.push(r)));
    const c5 = new InvestigationsController(() => {}, obsClient(cb => recv5 = cb));
    await c5.select('one');
    recv5({ ...snapshot(), type: 'investigation.snapshot' });
    await vi.waitFor(() => expect(rels5).toHaveLength(3));
    recv5({ type: 'investigation.event', event: { investigationId: 'one', sequence: 1, type: 'investigation.changed', payload: { version: 2, lifecycle: 'open', problemStatus: 'unconfirmed' } } });
    recv5({ type: 'investigation.disconnected', revoked: false });
    expect([c5.online, c5.detail, c5.snapshot]).toEqual([false, null, null]);
    const callsAtDrop = api.mock.calls.length;
    rels5[0]({ id: 'one', version: 2, title: '离线泄漏标题' }); rels5[1]({ items: [], nextBefore: null }); rels5[2]({ documents: [], nextBefore: null });
    await (c5 as any).refreshing;
    expect([api.mock.calls.length, c5.online, c5.detail]).toEqual([callsAtDrop, false, null]);

    api.mockImplementation(p => routeBasic(p, { version: 2, title: '重连恢复标题' }));
    recv5({ ...snapshot(), watermark: 2, type: 'investigation.snapshot' }); await (c5 as any).refreshing;
    expect([c5.online, c5.detail?.title]).toEqual([true, '重连恢复标题']);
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

  it('handles out-of-order run.terminal before run.started without locking partialContinuation and auto-refreshes stale partial snapshot', async () => {
    const snap = { ...snapshot(), runs: [], watermark: 0, metadata: { version: 2, lifecycle: 'open', problemStatus: 'unconfirmed' } };
    const afterTerminal = applyInvestigationEvent(snap as any, {
      schemaVersion: 1, investigationId: 'one', sequence: 1, occurredAt: '2026-12-30T05:50:44.000Z',
      type: 'run.terminal', requestId: 'req-1', runId: 'run-1', payload: { state: 'partial', resolution: 'known' },
    } as any);
    expect(afterTerminal.runs).toEqual([{ requestId: 'req-1', runId: 'run-1', state: 'partial', resolution: 'known' }]);

    const afterLateStart = applyInvestigationEvent(afterTerminal, {
      schemaVersion: 1, investigationId: 'one', sequence: 2, occurredAt: '2026-12-30T05:50:26.000Z',
      type: 'run.started', requestId: 'req-1', runId: 'run-1', payload: {},
    } as any);
    expect(afterLateStart.runs).toEqual([{ requestId: 'req-1', runId: 'run-1', state: 'partial', resolution: 'known' }]);

    let recv!: (e: any) => void;
    const refreshInvestigation = vi.fn();
    api.mockReset();
    api.mockImplementation(p => Promise.resolve(
      p.endsWith('/facts') ? { documents: [], nextBefore: null }
        : p.endsWith('/results') ? { items: [{ id: 'res-1', version: 1, requestId: 'req-1', runId: 'run-1', result: { facts: [] } }], nextBefore: null }
        : { id: 'one', version: 3, derivedRunState: 'partial', activeRequestId: null, lifecycle: 'waiting' },
    ) as any);
    const client = { ...obsClient(cb => recv = cb), refreshInvestigation } as any;
    const c = new InvestigationsController(() => {}, client);
    await c.select('one');
    recv({ ...snapshot(), runs: [{ requestId: 'req-1', runId: 'run-1', state: 'running', resolution: 'known' }], metadata: { version: 2, lifecycle: 'open', problemStatus: 'unconfirmed' }, type: 'investigation.snapshot' });
    await (c as any).refreshing;
    expect(c.continuationUnavailable).toBe(true);
    expect(refreshInvestigation).toHaveBeenCalledTimes(1);
    expect(refreshInvestigation).toHaveBeenCalledWith('one');
  });
});
