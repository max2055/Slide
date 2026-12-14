import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'lit';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../../api/index.js', () => ({ authFetch: fetchMock }));
import './database-log-tab.js';

// Exercise actual component handlers with controlled timers and transport, including late bodies.
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
};
let view: any;
beforeEach(async () => {
  vi.useFakeTimers(); fetchMock.mockReset();
  fetchMock.mockResolvedValue(response({ status: 'running' }));
  view = document.createElement('database-log-tab');
  // Connect without an instance to avoid unrelated list/stat requests.
  document.body.append(view); await view.updateComplete;
  view.instanceId = 1; await view.updateComplete; await Promise.resolve();
  fetchMock.mockClear();
  view.analysisId = 42; view.analysisLoading = true;
});
afterEach(() => { document.body.replaceChildren(); vi.useRealTimers(); });

describe('MAX-431 observation', () => {
  it('waits for a slow response before scheduling another request', async () => {
    const slow = deferred<Response>(); fetchMock.mockReturnValueOnce(slow.promise);
    view._startPolling(42);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    slow.resolve(response({ status: 'running' })); await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2999); expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('backs off HTTP, network and invalid-body errors, then resets after success', async () => {
    fetchMock.mockResolvedValueOnce(response({}, 503)).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(response({ status: 'unrecognized' })).mockResolvedValue(response({ status: 'running' }));
    view._startPolling(42);
    await vi.advanceTimersByTimeAsync(3000); expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5999); expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(12000); expect(fetchMock).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(24000); expect(fetchMock).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(3000); expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it.each(['running', 'pending', 'http-error', 'hung'])('stops after five minutes for %s without failing or resubmitting', async status => {
    const late = deferred<Response>();
    fetchMock.mockImplementation(() => status === 'hung' ? late.promise : Promise.resolve(response({ status }, status === 'http-error' ? 503 : 200)));
    view._startPolling(42); await vi.advanceTimersByTimeAsync(300_000); await view.updateComplete;
    expect(view.shadowRoot.textContent).toContain('状态未知');
    expect(view.shadowRoot.textContent).toContain('继续查询');
    expect(view.analysisStatus).not.toBe('failed');
    const count = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000); expect(fetchMock).toHaveBeenCalledTimes(count);
    expect(fetchMock.mock.calls.every(([, options]) => !options.method)).toBe(true);
    if (status === 'hung') expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    late.resolve(response({ status: 'completed', result: { summary: 'late' } }));
    await vi.advanceTimersByTimeAsync(0); expect(view.analysisResult).toBeNull();
    fetchMock.mockResolvedValue(response({ status: 'completed', result: { summary: 'recovered' } }));
    [...view.shadowRoot.querySelectorAll('button')].find((b: any) => b.textContent.trim() === '继续查询').click();
    await vi.advanceTimersByTimeAsync(3000); await view.updateComplete;
    expect(view.analysisResult.summary).toBe('recovered');
    expect(fetchMock.mock.calls.at(-1)[0]).toBe('/api/logs/analysis/42');
  });

  it.each(['completed', 'failed'])('stops on terminal status %s', async status => {
    fetchMock.mockResolvedValue(response({ status, result: { summary: 'done' }, error_message: '失败原因' }));
    view._startPolling(42); await vi.advanceTimersByTimeAsync(300_000);
    expect(fetchMock).toHaveBeenCalledTimes(1); expect(view.analysisLoading).toBe(false);
    expect(view.analysisStatus).toBe(status);
  });

  it('caps repeated errors at 30 seconds and handles invalid JSON', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError('invalid JSON')) });
    view._startPolling(42);
    for (const delay of [3000, 6000, 12000, 24000, 30000]) await vi.advanceTimersByTimeAsync(delay);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(29999); expect(fetchMock).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1); expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(view.observationMessage).toContain('30 秒后重试');
  });

  it('keeps a server unknown status recoverable without inventing completion or failure', async () => {
    fetchMock.mockResolvedValue(response({ status: 'unknown' })); view._startPolling(42);
    await vi.advanceTimersByTimeAsync(300_000); await view.updateComplete;
    expect(fetchMock).toHaveBeenCalledTimes(1); expect(view.analysisStatus).toBe('pending');
    expect(view.shadowRoot.textContent).toContain('任务状态未知');
    expect(view.analysisResult).toBeNull();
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
    fetchMock.mockResolvedValue(response({}, status)); view._startPolling(42);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(fetchMock).toHaveBeenCalledTimes(1); expect(view.accessInvalidated).toBe(true);
    expect(view.analysisId).toBeNull();
  });
});

it('MAX-444 renders all result branches as literal text without entity artifacts or HTML nodes', () => {
  const text = `<img src=x onerror="window.pwned=1"> a < b > c & "quote" 'single'`;
  view.analysisStatus = 'completed';
  view.analysisResult = { summary: text, [text]: [text, { [text]: text }, null, 7], object: { [text]: text }, scalar: text };
  const host = document.createElement('div'); render(view._renderAnalysisSection(), host);
  expect(host.textContent).toContain(text);
  expect(host.querySelector('p')!.textContent).toBe(text);
  expect(host.querySelector('strong')!.textContent).toBe('摘要');
  expect(host.querySelector('ul')!.textContent).toContain(`${text}: ${text}`);
  expect(host.querySelector('pre')!.textContent).toBe(JSON.stringify({ [text]: text }, null, 2));
  expect(host.textContent).not.toContain('&lt;'); expect(host.querySelector('img,script')).toBeNull();
});

it('MAX-717 shows only confirmed log counts and retries the failing read with the same filters', async () => {
  view.filterKeyword = 'marker';
  view.filterLevel = 'error';
  fetchMock.mockResolvedValueOnce(response({}, 503)).mockResolvedValueOnce(response({
    total: 4, by_level: { info: '1', warning: '1', error: '2', critical: '0' },
  }));
  await Promise.all([view.loadLogs(), view.loadStats()]);
  await view.updateComplete;
  expect(view.shadowRoot.querySelector('.stats-row').textContent).toContain('总计 4');
  expect(view.shadowRoot.textContent).not.toContain('范围内共');
  expect(view.shadowRoot.textContent).not.toContain('当前范围没有日志记录');
  const failedListUrl = fetchMock.mock.calls[0][0];

  fetchMock.mockClear();
  fetchMock.mockResolvedValueOnce(response({ logs: [], total: 0 }));
  view.shadowRoot.querySelector('p.error button').click();
  await vi.advanceTimersByTimeAsync(0);
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([failedListUrl]);
  expect(view.filterKeyword).toBe('marker');
  expect(view.shadowRoot.querySelector('.scope-note').textContent).toContain('范围内共 0 条（所选级别）');

  fetchMock.mockResolvedValueOnce(response({}, 503));
  await view.loadStats();
  await view.updateComplete;
  expect(view.shadowRoot.querySelector('.stats-row')).toBeNull();
  expect(view.shadowRoot.textContent).toContain('范围内共 0 条（所选级别）');
});

it('clears the native row and batch checkboxes when a keyword changes the visible row', async () => {
  view.analysisLoading = false;
  const logs = ['first', 'second'].map((message, index) => ({
    id: index + 1, instance_id: 1, message, raw_content: message, log_level: 'error', source: 'mysql_error',
    collected_at: '2026-11-26T00:00:00Z',
  }));
  fetchMock.mockResolvedValueOnce(response({ logs, total: logs.length }));
  await view.loadLogs();
  await view.updateComplete;
  const root: ShadowRoot = view.shadowRoot;
  const keyword = root.querySelector<HTMLInputElement>('[aria-label="本批日志关键字"]')!;
  const filter = async (text: string) => {
    keyword.value = text;
    keyword.dispatchEvent(new Event('input', { bubbles: true }));
    await view.updateComplete;
  };
  await filter('first');
  const first = root.querySelector<HTMLInputElement>('[aria-label="选择日志 1"]')!;
  first.click();
  await view.updateComplete;
  expect(first.checked).toBe(true);

  await filter('second');
  const second = root.querySelector<HTMLInputElement>('[aria-label="选择日志 2"]')!;
  expect(second.checked).toBe(false);
  expect(root.querySelector<HTMLInputElement>('[aria-label="选择本批日志"]')!.checked).toBe(false);
  expect(root.querySelector('button.btn-primary')!.textContent).toContain('前往正式调查 (0)');
  second.click();
  await view.updateComplete;
  expect(root.querySelector('button.btn-primary')!.textContent).toContain('前往正式调查 (1)');
  expect(root.textContent).not.toContain('AI 分析 (1)');

  fetchMock.mockClear();
  const popStates: string[] = [];
  const onPopState = () => popStates.push(location.pathname + location.search);
  window.addEventListener('popstate', onPopState);
  try {
    (root.querySelector('button.btn-primary') as HTMLButtonElement).click();
  } finally {
    window.removeEventListener('popstate', onPopState);
  }
  expect(fetchMock).not.toHaveBeenCalled();
  expect(popStates).toHaveLength(1);
  expect(popStates[0]).toContain('/workbench?entry=');
  const entry = JSON.parse(new URL(popStates[0], location.origin).searchParams.get('entry')!);
  expect(entry.resourceRefs).toEqual([{ type: 'instance', id: 1, role: 'primary' }]);
  expect(entry.returnTo).toBe('/instance-detail?id=1&detailTab=logs');
  expect(Date.parse(entry.to)).toBeLessThanOrEqual(Date.now());
  history.replaceState(null, '', '/');
});

it('builds backend-valid entry context from dashboard returnTo and clamps recent logs to now (Round-9 P1-2)', async () => {
  vi.setSystemTime(new Date('2026-12-14T12:00:00.000Z'));
  history.replaceState(null, '', '/instance-detail?id=1&returnTo=%2Fdashboard');
  view.analysisLoading = false;
  view.analysisId = null;
  const recent = '2026-12-14T11:58:30.000Z';
  fetchMock.mockResolvedValueOnce(response({
    total: 1,
    logs: [{ id: 9, instance_id: 1, source: 'mysql_error', log_level: 'error', message: 'recent error', collected_at: recent }],
  }));
  await view.loadLogs();
  await view.updateComplete;
  const root: ShadowRoot = view.shadowRoot;
  root.querySelector<HTMLInputElement>('[aria-label="选择日志 9"]')!.click();
  await view.updateComplete;

  const popStates: string[] = [];
  const onPopState = () => popStates.push(location.pathname + location.search);
  window.addEventListener('popstate', onPopState);
  try {
    (root.querySelector('button.btn-primary') as HTMLButtonElement).click();
  } finally {
    window.removeEventListener('popstate', onPopState);
  }
  expect(popStates).toHaveLength(1);
  const entry = JSON.parse(new URL(popStates[0], location.origin).searchParams.get('entry')!);
  expect(entry.returnTo).toBe('/instance-detail?id=1&detailTab=logs');
  expect(entry.returnTo).not.toMatch(/%2f/i);
  expect(Date.parse(entry.to)).toBeLessThanOrEqual(Date.now());
  expect(Date.parse(entry.from)).toBeLessThan(Date.parse(recent));
  expect(Date.parse(entry.to)).toBeGreaterThanOrEqual(Date.parse(recent));

  // Future-skewed log shows clear error instead of navigating with invalid context
  history.replaceState(null, '', '/instance-detail?id=1');
  const future = '2026-12-14T12:10:00.000Z';
  fetchMock.mockResolvedValueOnce(response({
    total: 1,
    logs: [{ id: 10, instance_id: 1, source: 'mysql_error', log_level: 'error', message: 'future log', collected_at: future }],
  }));
  await view.loadLogs();
  await view.updateComplete;
  root.querySelector<HTMLInputElement>('[aria-label="选择日志 10"]')!.click();
  await view.updateComplete;
  (root.querySelector('button.btn-primary') as HTMLButtonElement).click();
  await view.updateComplete;
  expect(root.textContent).toContain('晚于当前时间');
  expect(location.pathname).toBe('/instance-detail');
  history.replaceState(null, '', '/');
});

it('handles 31-day historical boundary without false future-log error (Round-10 P2-1)', async () => {
  vi.setSystemTime(new Date('2026-12-14T12:00:00.000Z'));
  history.replaceState(null, '', '/instance-detail?id=1');
  view.analysisLoading = false;
  view.analysisId = null;
  const maxSpanSec = 31 * 86400;
  const latestMs = Date.parse('2026-12-14T10:00:00.000Z'); // 2h ago

  // Exactly 31d-60s and exactly 31d must both succeed and cover [early, latest] within <= 31d
  for (const offsetSec of [maxSpanSec - 60, maxSpanSec]) {
    const earlyIso = new Date(latestMs - offsetSec * 1000).toISOString();
    const latestIso = new Date(latestMs).toISOString();
    fetchMock.mockResolvedValueOnce(response({
      total: 2,
      logs: [
        { id: 11, instance_id: 1, source: 'mysql_error', log_level: 'error', message: 'latest', collected_at: latestIso },
        { id: 12, instance_id: 1, source: 'mysql_error', log_level: 'error', message: 'earliest', collected_at: earlyIso },
      ],
    }));
    await view.loadLogs();
    await view.updateComplete;
    const root: ShadowRoot = view.shadowRoot;
    root.querySelector<HTMLInputElement>('[aria-label="选择日志 11"]')!.click();
    root.querySelector<HTMLInputElement>('[aria-label="选择日志 12"]')!.click();
    await view.updateComplete;
    (root.querySelector('button.btn-primary') as HTMLButtonElement).click();
    await view.updateComplete;
    expect(location.pathname).toBe('/workbench');
    const entry = JSON.parse(new URL(location.href).searchParams.get('entry')!);
    expect(Date.parse(entry.from)).toBeLessThanOrEqual(Date.parse(earlyIso));
    expect(Date.parse(entry.to)).toBeGreaterThanOrEqual(Date.parse(latestIso));
    expect(Date.parse(entry.to) - Date.parse(entry.from)).toBeLessThanOrEqual(maxSpanSec * 1000);
    expect(Date.parse(entry.to)).toBeLessThanOrEqual(Date.now());
    history.replaceState(null, '', '/instance-detail?id=1');
  }

  // 31d + 1s must fail with span-exceeded message (NOT future-log message)
  const overIso = new Date(latestMs - (maxSpanSec + 1) * 1000).toISOString();
  const latestIso = new Date(latestMs).toISOString();
  fetchMock.mockResolvedValueOnce(response({
    total: 2,
    logs: [
      { id: 13, instance_id: 1, source: 'mysql_error', log_level: 'error', message: 'latest', collected_at: latestIso },
      { id: 14, instance_id: 1, source: 'mysql_error', log_level: 'error', message: 'too old', collected_at: overIso },
    ],
  }));
  await view.loadLogs();
  await view.updateComplete;
  const root: ShadowRoot = view.shadowRoot;
  root.querySelector<HTMLInputElement>('[aria-label="选择日志 13"]')!.click();
  root.querySelector<HTMLInputElement>('[aria-label="选择日志 14"]')!.click();
  await view.updateComplete;
  (root.querySelector('button.btn-primary') as HTMLButtonElement).click();
  await view.updateComplete;
  expect(root.textContent).toContain('31 天上限');
  expect(root.textContent).not.toContain('晚于当前时间');
  expect(location.pathname).toBe('/instance-detail');
  history.replaceState(null, '', '/');
});

it('can open retained log records older than the rolling time filters', async () => {
  fetchMock.mockResolvedValue(response({
    total: 1,
    logs: [{ id: 18, source: 'other', log_level: 'error', message: '归档记录', collected_at: '2026-01-01T00:00:00Z' }],
  }));
  const windowPicker = view.shadowRoot.querySelector('select[aria-label="日志时间范围"]') as HTMLSelectElement;
  windowPicker.value = 'all';
  windowPicker.dispatchEvent(new Event('change'));
  await vi.advanceTimersByTimeAsync(0);
  const requested = new URL(fetchMock.mock.calls[0][0], location.origin);
  expect(requested.pathname).toBe('/api/logs');
  expect(requested.searchParams.has('startTime')).toBe(false);
  expect(requested.searchParams.has('endTime')).toBe(false);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(view.shadowRoot.textContent).toContain('归档记录');
});
