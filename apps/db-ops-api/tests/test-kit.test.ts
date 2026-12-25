import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { multiTest, smoke, workflow } from './test-kit.js';

const cases = [
  { name: 'JSON object', text: '{"id":7,"ok":true}', status: 201, raw: { id: 7, ok: true } },
  { name: 'JSON array', text: '[1,"two",null]', status: 200, raw: [1, 'two', null] },
  { name: 'JSON null', text: 'null', status: 200, raw: null },
  { name: 'JSON boolean', text: 'false', status: 200, raw: false },
  { name: 'JSON number', text: '0', status: 200, raw: 0 },
  { name: 'JSON string', text: '"message"', status: 200, raw: 'message' },
  { name: 'plain text', text: 'upstream unavailable', status: 502, raw: 'upstream unavailable' },
  { name: 'HTML', text: '<html>Bad gateway</html>', status: 502, raw: '<html>Bad gateway</html>' },
  { name: 'malformed JSON', text: '{"error":', status: 500, raw: '{"error":' },
  { name: 'empty error', text: '', status: 503, raw: '' },
  { name: 'no content', text: null, status: 204, raw: '' },
  { name: 'whitespace', text: ' \n\t', status: 200, raw: ' \n\t' },
];
const stubFetch = (fn: ReturnType<typeof vi.fn>) => { vi.stubGlobal('fetch', fn); return fn; };

describe('test-kit response diagnostics', () => {
  beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it.each(cases)('preserves $name and HTTP status with one body read', async ({ text, status, raw }) => {
    const res = new Response(text, { status });
    const textRead = vi.spyOn(res, 'text'), jsonRead = vi.spyOn(res, 'json');
    const fetchMock = stubFetch(vi.fn().mockResolvedValue(res));
    const assertion = vi.fn((r: Response, body: unknown) => { expect(r).toBe(res); expect(r.status).toBe(status); expect(body).toEqual(raw); return { passed: true, details: [] }; });
    expect(await multiTest('response', 'GET', '/isolated', [{ name: 'body', assert: assertion }])).toEqual({ passed: 1, failed: 0, errors: [] });
    expect(assertion).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(textRead.mock.calls.length + jsonRead.mock.calls.length).toBe(1);
  });

  it.each(cases)('passes $name and its real status to workflow assertions', async ({ text, status, raw }) => {
    stubFetch(vi.fn().mockResolvedValue(new Response(text, { status })));
    const assertion = vi.fn((r: Response, body: unknown) => { expect(r.status).toBe(status); expect(body).toEqual(raw); return 'diagnostic retained'; });
    const res = await workflow('response', [{ name: 'body', method: 'GET', path: '/isolated', assert: assertion }]);
    expect(assertion).toHaveBeenCalledOnce();
    expect(res.stepResults).toEqual([{ name: 'body', passed: false, status, error: 'diagnostic retained' }]);
    expect(res.errors).toEqual(['[response] body: diagnostic retained']);
  });

  it('reports non-JSON HTTP errors in multiTest, workflow, and smoke', async () => {
    stubFetch(vi.fn().mockResolvedValue(new Response('upstream unavailable', { status: 502 })));
    expect(await multiTest('gateway', 'GET', '/isolated', [{ name: 'default' }])).toEqual({ passed: 0, failed: 1, errors: ['[gateway] default: HTTP 502'] });
    expect(console.log).toHaveBeenCalledWith('  ❌ default — HTTP 502: upstream unavailable');

    stubFetch(vi.fn().mockResolvedValue(new Response('<html>Bad gateway</html>', { status: 502 })));
    const wf = await workflow('gateway', [{ name: 'default', method: 'GET', path: '/isolated' }]);
    expect(wf.stepResults).toEqual([{ name: 'default', passed: false, status: 502, error: undefined }]);
    expect(wf.errors).toEqual(['[gateway] default: HTTP 502']);

    stubFetch(vi.fn().mockResolvedValue(new Response('upstream unavailable', { status: 502 })));
    await expect(smoke([{ name: 'gateway', method: 'GET', path: '/isolated' }])).resolves.toEqual({ passed: 0, failed: 1 });
    expect(console.log).toHaveBeenCalledWith('  ❌ gateway — HTTP 502: upstream unavailable');
  });

  it('keeps JSON extraction available to later workflow steps', async () => {
    stubFetch(vi.fn().mockResolvedValueOnce(new Response('{"id":7}')).mockResolvedValueOnce(new Response('done')));
    const res = await workflow('extract', [
      { name: 'create', method: 'POST', path: '/isolated', extract: 'id' },
      { name: 'use', method: 'POST', path: '/isolated', body: { id: '${{id}}' }, assert: (_r, body, vars) => body === 'done' && vars.id === 7 },
    ]);
    expect(res.passed).toBe(true);
    expect(fetch).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ body: '{"id":7}' }));
  });

  it('preserves stream read failures and fetch failures across callers', async () => {
    stubFetch(vi.fn(async () => new Response(new ReadableStream({ start(c) { c.error(new Error('connection lost during body read')); } }))));
    expect((await multiTest('read', 'GET', '/isolated', [{ name: 'broken' }])).errors).toEqual(['[read] broken: connection lost during body read']);
    expect((await workflow('read', [{ name: 'broken', method: 'GET', path: '/isolated' }])).stepResults).toEqual([{ name: 'broken', passed: false, status: 0, error: 'connection lost during body read' }]);
    await expect(smoke([{ name: 'broken', method: 'GET', path: '/isolated' }])).rejects.toThrow('connection lost during body read');

    stubFetch(vi.fn().mockRejectedValue(new Error('network unavailable')));
    expect((await multiTest('network', 'GET', '/isolated', [{ name: 'offline' }])).errors).toEqual(['[network] offline: network unavailable']);
  });
});
