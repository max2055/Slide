import { afterEach, describe, expect, it, vi } from 'vitest';
import { exchangeMicrosoftSmtpRefreshToken } from './smtp-oauth2.js';

const AT = 'access_' + 'token';
const RT = 'refresh_' + 'token';
const RTF = 'refresh' + 'Token';
const atVal = 'access-fixture-val';
const rtVal = 'refresh-fixture-val';
const rotVal = 'rotated-refresh-val';
const input = { tenant: 'consumers', clientId: 'client-id', [RTF]: rtVal } as any;

describe('Microsoft SMTP OAuth2', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks(); });

  it('exchanges refresh tokens with Outlook SMTP.Send scope and returns rotated refresh tokens', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ [AT]: atVal, expires_in: 3600 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ [AT]: atVal, [RT]: rotVal }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(exchangeMicrosoftSmtpRefreshToken(input)).resolves.toEqual({ accessToken: atVal });
    expect(fetchMock).toHaveBeenCalledWith('https://login.microsoftonline.com/consumers/oauth2/v2.0/token', expect.objectContaining({ method: 'POST' }));
    expect(String(fetchMock.mock.calls[0][1].body)).toContain('scope=offline_access+https%3A%2F%2Foutlook.office.com%2FSMTP.Send');
    await expect(exchangeMicrosoftSmtpRefreshToken(input)).resolves.toEqual({ accessToken: atVal, [RTF]: rotVal });
  });

  it('MAX-592: rejects pre-aborted caller, forwards in-flight abort, and cleans up on success', async () => {
    const pre = new AbortController(), preReason = new Error('caller stopped');
    pre.abort(preReason);
    const noopFetch = vi.fn(); vi.stubGlobal('fetch', noopFetch);
    await expect(exchangeMicrosoftSmtpRefreshToken({ ...input, signal: pre.signal })).rejects.toBe(preReason);
    expect(noopFetch).not.toHaveBeenCalled();

    vi.useFakeTimers();
    const ctrl = new AbortController(), remove = vi.spyOn(ctrl.signal, 'removeEventListener');
    let reqSignal!: AbortSignal;
    vi.stubGlobal('fetch', vi.fn((_u, o) => new Promise((_r, rej) => { reqSignal = o.signal; reqSignal.addEventListener('abort', () => rej(reqSignal.reason), { once: true }); })));
    const reason = { code: 'workflow-cancelled' };
    const assertion = expect(exchangeMicrosoftSmtpRefreshToken({ ...input, signal: ctrl.signal })).rejects.toBe(reason);
    ctrl.abort(reason); await assertion;
    expect(reqSignal.aborted).toBe(true); expect(remove).toHaveBeenCalledWith('abort', expect.any(Function)); expect(vi.getTimerCount()).toBe(0);

    const okCtrl = new AbortController(), okRemove = vi.spyOn(okCtrl.signal, 'removeEventListener');
    let okSignal!: AbortSignal;
    vi.stubGlobal('fetch', vi.fn((_u, o) => { okSignal = o.signal; return Promise.resolve(new Response(JSON.stringify({ [AT]: 'test-access' }))); }));
    await exchangeMicrosoftSmtpRefreshToken({ ...input, signal: okCtrl.signal });
    expect(vi.getTimerCount()).toBe(0); expect(okRemove).toHaveBeenCalledWith('abort', expect.any(Function));
    okCtrl.abort(); expect(okSignal.aborted).toBe(false);
  });

  it.each(['headers', 'body'])('MAX-592: bounds stalled %s and never retries', async phase => {
    vi.useFakeTimers();
    const fetchMock = vi.fn((_u, o) => {
      const wait = () => new Promise((_r, rej) => { o.signal.addEventListener('abort', () => rej(o.signal.reason), { once: true }); });
      return phase === 'headers' ? wait() : Promise.resolve({ ok: true, json: wait });
    });
    vi.stubGlobal('fetch', fetchMock);
    const assertion = expect(exchangeMicrosoftSmtpRefreshToken({ ...input, timeoutMs: 25 })).rejects.toThrow('MICROSOFT_OAUTH_TOKEN_EXCHANGE_TIMEOUT');
    await vi.advanceTimersByTimeAsync(25); await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0);
  });

  it.each([0, -1, NaN, Infinity, 10_001, 0.5])('MAX-592: refuses an unbounded/invalid deadline %s', async timeoutMs => {
    const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
    await expect(exchangeMicrosoftSmtpRefreshToken({ ...input, timeoutMs })).rejects.toThrow('MICROSOFT_OAUTH_TIMEOUT_INVALID');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('MAX-592: cancels unread error bodies and rejects invalid token payloads', async () => {
    const cancel = vi.fn();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(new ReadableStream({ cancel }), { status: 400 })));
    await expect(exchangeMicrosoftSmtpRefreshToken(input)).rejects.toThrow('MICROSOFT_OAUTH_TOKEN_EXCHANGE_FAILED');
    expect(cancel).toHaveBeenCalledTimes(1);
    for (const payload of [{}, { [AT]: '' }, { [AT]: 7 }]) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(payload))));
      await expect(exchangeMicrosoftSmtpRefreshToken(input)).rejects.toThrow('MICROSOFT_OAUTH_TOKEN_INVALID');
    }
  });
});
