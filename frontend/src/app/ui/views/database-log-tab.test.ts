import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'lit';
import { deferred, jsonResponse } from '../../../testing/test-harness.ts';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../../api/index.js', () => ({ authFetch: fetchMock }));
import './database-log-tab.js';

const res = (body: unknown, status = 200) => jsonResponse(body, status);
let view: any;

beforeEach(async () => {
  vi.useFakeTimers(); fetchMock.mockReset();
  fetchMock.mockResolvedValue(res({ status: 'running' }));
  view = document.createElement('database-log-tab');
  document.body.append(view); await view.updateComplete;
  view.instanceId = 1; await view.updateComplete; await Promise.resolve();
  fetchMock.mockClear();
  view.analysisId = 42; view.analysisLoading = true;
});
afterEach(() => { document.body.replaceChildren(); history.replaceState(null, '', '/'); vi.useRealTimers(); });

describe('MAX-431 observation', () => {
  it('waits for slow responses, backs off errors to 30s cap, handles unknown/invalid JSON, and resets after success', async () => {
    const slow = deferred<Response>(); fetchMock.mockReturnValueOnce(slow.promise);
    view._startPolling(42);
    await vi.advanceTimersByTimeAsync(12_000); expect(fetchMock).toHaveBeenCalledTimes(1);
    slow.resolve(res({ status: 'running' })); await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2999); expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); expect(fetchMock).toHaveBeenCalledTimes(2);
    view._stopPolling(); fetchMock.mockClear();

    fetchMock.mockResolvedValueOnce(res({}, 503)).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(res({ status: 'unrecognized' })).mockResolvedValue(res({ status: 'running' }));
    view._startPolling(42);
    await vi.advanceTimersByTimeAsync(3000); expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5999); expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(12000); expect(fetchMock).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(24000); expect(fetchMock).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(3000); expect(fetchMock).toHaveBeenCalledTimes(5);
    view._stopPolling(); fetchMock.mockClear();

    // 30s cap on invalid JSON
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError('invalid JSON')) });
    view._startPolling(42);
    for (const d of [3000, 6000, 12000, 24000, 30000]) await vi.advanceTimersByTimeAsync(d);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(29999); expect(fetchMock).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1); expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(view.observationMessage).toContain('30 秒后重试');
    view._stopPolling(); fetchMock.mockClear();

    // Server unknown status stays recoverable
    view.analysisStatus = 'pending';
    fetchMock.mockResolvedValue(res({ status: 'unknown' })); view._startPolling(42);
    await vi.advanceTimersByTimeAsync(300_000); await view.updateComplete;
    expect([fetchMock.mock.calls.length, view.analysisStatus, view.analysisResult]).toEqual([1, 'pending', null]);
    expect(view.shadowRoot.textContent).toContain('任务状态未知');
  });

  it.each(['running', 'pending', 'http-error', 'hung'])('stops after five minutes for %s without failing or resubmitting', async status => {
    const late = deferred<Response>();
    fetchMock.mockImplementation(() => status === 'hung' ? late.promise : Promise.resolve(res({ status }, status === 'http-error' ? 503 : 200)));
    view._startPolling(42); await vi.advanceTimersByTimeAsync(300_000); await view.updateComplete;
    expect(view.shadowRoot.textContent).toMatch(/状态未知.*继续查询|继续查询.*状态未知/s);
    expect(view.analysisStatus).not.toBe('failed');
    const count = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000); expect(fetchMock).toHaveBeenCalledTimes(count);
    expect(fetchMock.mock.calls.every(([, o]) => !o.method)).toBe(true);
    if (status === 'hung') expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    late.resolve(res({ status: 'completed', result: { summary: 'late' } }));
    await vi.advanceTimersByTimeAsync(0); expect(view.analysisResult).toBeNull();
    fetchMock.mockResolvedValue(res({ status: 'completed', result: { summary: 'recovered' } }));
    [...view.shadowRoot.querySelectorAll('button')].find((b: any) => b.textContent.trim() === '继续查询').click();
    await vi.advanceTimersByTimeAsync(3000); await view.updateComplete;
    expect(view.analysisResult.summary).toBe('recovered');
    expect(fetchMock.mock.calls.at(-1)[0]).toBe('/api/logs/analysis/42');
  });

  it.each(['completed', 'failed'])('stops on terminal status %s', async status => {
    fetchMock.mockResolvedValue(res({ status, result: { summary: 'done' }, error_message: '失败原因' }));
    view._startPolling(42); await vi.advanceTimersByTimeAsync(300_000);
    expect([fetchMock.mock.calls.length, view.analysisLoading, view.analysisStatus]).toEqual([1, false, status]);
  });

  it.each(['switch', 'disconnect', 'close', 'permissions', 'restart'])('ignores late JSON after %s', async action => {
    const body = deferred<unknown>(); const json = vi.fn(() => body.promise);
    fetchMock.mockResolvedValue({ ok: true, status: 200, json });
    view._startPolling(42); await vi.advanceTimersByTimeAsync(3000); expect(json).toHaveBeenCalled();
    if (action === 'switch') { view.instanceId = 2; await view.updateComplete; }
    if (action === 'disconnect') view.remove();
    if (action === 'close') view._closeAnalysisResult();
    if (action === 'permissions') window.dispatchEvent(new Event('slide-permissions-loaded'));
    if (action === 'restart') view._startPolling(42);
    body.resolve({ status: 'completed', result: { summary: 'obsolete' } });
    await vi.advanceTimersByTimeAsync(0); expect(view.analysisResult).toBeNull();
    view._stopPolling();
  });

  it.each([401, 403])('invalidates context on HTTP %s', async status => {
    fetchMock.mockResolvedValue(res({}, status)); view._startPolling(42);
    await vi.advanceTimersByTimeAsync(300_000);
    expect([fetchMock.mock.calls.length, view.accessInvalidated, view.analysisId]).toEqual([1, true, null]);
  });
});

it('renders literal result text (#MAX-444), confirmed log counts (#MAX-717), rolling/all filter, and safe investigation entry contexts', async () => {
  // Literal text escaping
  const text = `<img src=x onerror="window.pwned=1"> a < b > c & "quote" 'single'`;
  view.analysisStatus = 'completed';
  view.analysisResult = { summary: text, [text]: [text, { [text]: text }, null, 7], object: { [text]: text }, scalar: text };
  const host = document.createElement('div'); render(view._renderAnalysisSection(), host);
  expect([host.querySelector('p')!.textContent, host.querySelector('strong')!.textContent]).toEqual([text, '摘要']);
  expect(host.querySelector('ul')!.textContent).toContain(`${text}: ${text}`);
  expect(host.querySelector('pre')!.textContent).toBe(JSON.stringify({ [text]: text }, null, 2));
  expect(host.textContent).not.toContain('&lt;'); expect(host.querySelector('img,script')).toBeNull();

  // Confirmed log counts & exact retry (#MAX-717)
  view.filterKeyword = 'marker'; view.filterLevel = 'error';
  fetchMock.mockResolvedValueOnce(res({}, 503)).mockResolvedValueOnce(res({ total: 4, by_level: { info: '1', warning: '1', error: '2', critical: '0' } }));
  await Promise.all([view.loadLogs(), view.loadStats()]); await view.updateComplete;
  expect(view.shadowRoot.querySelector('.stats-row').textContent).toContain('总计 4');
  expect(view.shadowRoot.textContent).not.toMatch(/范围内共|当前范围没有日志记录/);
  const failedUrl = fetchMock.mock.calls[0][0];
  fetchMock.mockClear(); fetchMock.mockResolvedValueOnce(res({ logs: [], total: 0 }));
  view.shadowRoot.querySelector('p.error button').click(); await vi.advanceTimersByTimeAsync(0);
  expect(fetchMock.mock.calls.map(([u]) => u)).toEqual([failedUrl]);
  expect(view.shadowRoot.querySelector('.scope-note').textContent).toContain('范围内共 0 条（所选级别）');
  fetchMock.mockResolvedValueOnce(res({}, 503)); await view.loadStats(); await view.updateComplete;
  expect(view.shadowRoot.querySelector('.stats-row')).toBeNull();

  // Retained all-time filter
  view.filterKeyword = '';
  fetchMock.mockClear();
  fetchMock.mockResolvedValueOnce(res({ total: 1, logs: [{ id: 18, source: 'other', log_level: 'error', message: '归档记录', collected_at: '2026-01-01T00:00:00Z' }] }));
  const picker = view.shadowRoot.querySelector('select[aria-label="日志时间范围"]') as HTMLSelectElement;
  picker.value = 'all'; picker.dispatchEvent(new Event('change')); await vi.advanceTimersByTimeAsync(0);
  const reqUrl = new URL(fetchMock.mock.calls[0][0], location.origin);
  expect([reqUrl.pathname, reqUrl.searchParams.has('startTime'), reqUrl.searchParams.has('endTime')]).toEqual(['/api/logs', false, false]);
  expect(view.shadowRoot.textContent).toContain('归档记录');

  // Keyword filter clears checkboxes & launches formal investigation entry
  view.analysisLoading = false; view.analysisId = null; view.filterKeyword = '';
  const root: ShadowRoot = view.shadowRoot;
  const kw = root.querySelector<HTMLInputElement>('[aria-label="本批日志关键字"]')!;
  const filter = async (s: string) => { kw.value = s; kw.dispatchEvent(new Event('input', { bubbles: true })); await view.updateComplete; };
  fetchMock.mockResolvedValueOnce(res({ total: 2, logs: ['first', 'second'].map((m, i) => ({ id: i + 1, instance_id: 1, message: m, raw_content: m, log_level: 'error', source: 'mysql_error', collected_at: '2026-11-26T00:00:00Z' })) }));
  await view.loadLogs(); await view.updateComplete;
  await filter('first');
  root.querySelector<HTMLInputElement>('[aria-label="选择日志 1"]')!.click(); await view.updateComplete;
  await filter('second');
  const secondCb = root.querySelector<HTMLInputElement>('[aria-label="选择日志 2"]')!;
  expect([secondCb.checked, root.querySelector<HTMLInputElement>('[aria-label="选择本批日志"]')!.checked]).toEqual([false, false]);
  expect(root.querySelector('button.btn-primary')!.textContent).toContain('前往正式调查 (0)');
  secondCb.click(); await view.updateComplete;
  expect(root.querySelector('button.btn-primary')!.textContent).toContain('前往正式调查 (1)');
  expect(root.textContent).not.toContain('AI 分析 (1)');

  fetchMock.mockClear();
  const pops: string[] = []; const onPop = () => pops.push(location.pathname + location.search);
  window.addEventListener('popstate', onPop);
  try { (root.querySelector('button.btn-primary') as HTMLButtonElement).click(); } finally { window.removeEventListener('popstate', onPop); }
  expect(fetchMock).not.toHaveBeenCalled();
  const e1 = JSON.parse(new URL(pops[0], location.origin).searchParams.get('entry')!);
  expect([e1.resourceRefs, e1.returnTo]).toEqual([[{ type: 'instance', id: 1, role: 'primary' }], '/instance-detail?id=1&detailTab=logs']);
  expect(Date.parse(e1.to)).toBeLessThanOrEqual(Date.now());
  await filter('');

  // Clamping recent logs, rejecting future logs, and 31-day boundary (Rounds 9-10)
  vi.setSystemTime(new Date('2026-12-14T12:00:00.000Z'));
  history.replaceState(null, '', '/instance-detail?id=1&returnTo=%2Fdashboard');
  const recent = '2026-12-14T11:58:30.000Z';
  fetchMock.mockResolvedValueOnce(res({ total: 1, logs: [{ id: 9, instance_id: 1, source: 'mysql_error', log_level: 'error', message: 'recent', collected_at: recent }] }));
  await view.loadLogs(); await view.updateComplete;
  root.querySelector<HTMLInputElement>('[aria-label="选择日志 9"]')!.click(); await view.updateComplete;
  (root.querySelector('button.btn-primary') as HTMLButtonElement).click();
  const e2 = JSON.parse(new URL(location.href).searchParams.get('entry')!);
  expect(e2.returnTo).toBe('/instance-detail?id=1&detailTab=logs');
  expect(Date.parse(e2.from)).toBeLessThan(Date.parse(recent));
  expect(Date.parse(e2.to)).toBeGreaterThanOrEqual(Date.parse(recent));
  expect(Date.parse(e2.to)).toBeLessThanOrEqual(Date.now());

  // Future log blocked
  history.replaceState(null, '', '/instance-detail?id=1');
  fetchMock.mockResolvedValueOnce(res({ total: 1, logs: [{ id: 10, instance_id: 1, source: 'mysql_error', log_level: 'error', message: 'future', collected_at: '2026-12-14T12:10:00.000Z' }] }));
  await view.loadLogs(); await view.updateComplete;
  root.querySelector<HTMLInputElement>('[aria-label="选择日志 10"]')!.click(); await view.updateComplete;
  (root.querySelector('button.btn-primary') as HTMLButtonElement).click(); await view.updateComplete;
  expect(root.textContent).toContain('晚于当前时间'); expect(location.pathname).toBe('/instance-detail');

  // 31-day boundary (exact succeeds, +1s fails)
  const maxSpan = 31 * 86400;
  const latestMs = Date.parse('2026-12-14T10:00:00.000Z');
  for (const off of [maxSpan - 60, maxSpan]) {
    const earlyIso = new Date(latestMs - off * 1000).toISOString(), latestIso = new Date(latestMs).toISOString();
    fetchMock.mockResolvedValueOnce(res({ total: 2, logs: [
      { id: 11, instance_id: 1, source: 'mysql_error', log_level: 'error', message: 'latest', collected_at: latestIso },
      { id: 12, instance_id: 1, source: 'mysql_error', log_level: 'error', message: 'earliest', collected_at: earlyIso },
    ] }));
    await view.loadLogs(); await view.updateComplete;
    root.querySelector<HTMLInputElement>('[aria-label="选择日志 11"]')!.click();
    root.querySelector<HTMLInputElement>('[aria-label="选择日志 12"]')!.click();
    await view.updateComplete; (root.querySelector('button.btn-primary') as HTMLButtonElement).click(); await view.updateComplete;
    expect(location.pathname).toBe('/workbench');
    const eb = JSON.parse(new URL(location.href).searchParams.get('entry')!);
    expect(Date.parse(eb.from)).toBeLessThanOrEqual(Date.parse(earlyIso));
    expect(Date.parse(eb.to)).toBeGreaterThanOrEqual(Date.parse(latestIso));
    expect(Date.parse(eb.to) - Date.parse(eb.from)).toBeLessThanOrEqual(maxSpan * 1000);
    history.replaceState(null, '', '/instance-detail?id=1');
  }

  const overIso = new Date(latestMs - (maxSpan + 1) * 1000).toISOString();
  fetchMock.mockResolvedValueOnce(res({ total: 2, logs: [
    { id: 13, instance_id: 1, source: 'mysql_error', log_level: 'error', message: 'latest', collected_at: new Date(latestMs).toISOString() },
    { id: 14, instance_id: 1, source: 'mysql_error', log_level: 'error', message: 'too old', collected_at: overIso },
  ] }));
  await view.loadLogs(); await view.updateComplete;
  root.querySelector<HTMLInputElement>('[aria-label="选择日志 13"]')!.click();
  root.querySelector<HTMLInputElement>('[aria-label="选择日志 14"]')!.click();
  await view.updateComplete; (root.querySelector('button.btn-primary') as HTMLButtonElement).click(); await view.updateComplete;
  expect(root.textContent).toContain('31 天上限'); expect(root.textContent).not.toContain('晚于当前时间');
  expect(location.pathname).toBe('/instance-detail');
});
