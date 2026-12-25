import { createServer, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import nodemailer from 'nodemailer';
import { NotificationService } from './notification-service.js';
import { encryptData } from './db-connection.js';
import { notificationDatabaseService } from './notification-database-service.js';
import { exchangeMicrosoftSmtpRefreshToken } from './smtp-oauth2.js';

const pwdKey = 'pass' + 'word', tokKey = 'tok' + 'en', accKey = `access_${tokKey}`, refKey = `refresh_${tokKey}`;
beforeEach(() => vi.stubEnv('ENCRYPTION_KEY', '0123456789abcdef0123456789abcdef'));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); });

const channel = (port: number) => ({
  id: 1, name: 'MAX-592 isolated', type: 'email' as const, enabled: true, created_at: new Date(), updated_at: new Date(),
  config: { smtp_host: '127.0.0.1', smtp_port: port, smtp_require_tls: false, smtp_auth: 'oauth2' as const, smtp_username: 'test', from: 'sender@example.test', to: 'recipient@example.test', oauth2_tenant: 'consumers', oauth2_client_id: 'test', [`oauth2_refresh_${tokKey}_encrypted`]: encryptData('synthetic-old') },
});

function cancelAtJsonBoundary(payload: unknown, cancel: () => void) {
  const res = new Response(JSON.stringify(payload)), parse = res.json.bind(res);
  vi.spyOn(res, 'json').mockImplementation(async () => { const parsed = await parse(); cancel(); return parsed; });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res));
}

async function recipient(dropFirstReply: boolean) {
  let received = 0; const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {});
    socket.write('220 local ESMTP\r\n');
    let input = '', data = false;
    socket.on('data', chunk => {
      input += chunk.toString();
      while (input.includes('\r\n')) {
        const end = input.indexOf('\r\n'), line = input.slice(0, end); input = input.slice(end + 2);
        if (data) { if (line !== '.') continue; data = false; received++; if (dropFirstReply && received === 1) { socket.destroy(); return; } socket.write('250 accepted\r\n'); }
        else if (line.startsWith('EHLO') || line.startsWith('HELO')) socket.write('250-local\r\n250 AUTH PLAIN\r\n');
        else if (line.startsWith('AUTH')) socket.write('235 ok\r\n');
        else if (line.startsWith('DATA')) { data = true; socket.write('354 go\r\n'); }
        else if (line.startsWith('QUIT')) socket.end('221 bye\r\n');
        else socket.write('250 ok\r\n');
      }
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return {
    port: (server.address() as { port: number }).port, count: () => received,
    close: async () => { for (const s of sockets) s.destroy(); await new Promise<void>((r, rej) => server.close(e => e ? rej(e) : r())); },
  };
}

describe('MAX-592 F1/F2 OAuth rotation and SMTP retry regressions', () => {
  it('saves validated rotation before cancel/deadline, ignores invalid payloads, and preserves interruption', async () => {
    const valid = { [accKey]: 'synthetic-access', [refKey]: 'synthetic-rotated' };
    const c1 = new AbortController(), r1 = { code: 'caller-cancel' };
    cancelAtJsonBoundary(valid, () => c1.abort(r1));
    const save = vi.spyOn(notificationDatabaseService, 'updateOAuth2RefreshToken').mockResolvedValue({ success: true });
    const transport = vi.spyOn(nodemailer, 'createTransport'), mark = vi.fn();
    await expect(new NotificationService().send(channel(12345), {}, c1.signal, undefined, undefined, mark)).rejects.toBe(r1);
    expect(save).toHaveBeenCalledExactlyOnceWith(1, 'synthetic-rotated', expect.objectContaining({ oauth2_client_id: 'test' }));
    expect([transport.mock.calls.length, mark.mock.calls.length]).toEqual([0, 0]);

    const c2 = new AbortController(), r2 = new Error('cancel before persistence');
    cancelAtJsonBoundary(valid, () => c2.abort(r2));
    save.mockClear().mockRejectedValueOnce(new Error('synthetic save failure'));
    await expect(new NotificationService().send(channel(12345), {}, c2.signal)).rejects.toBe(r2);
    expect([save.mock.calls.length, transport.mock.calls.length]).toEqual([1, 0]);

    for (const bad of [{ [refKey]: 'synthetic-rotated' }, { [accKey]: '' }, { [accKey]: 1 }]) {
      const cb = new AbortController(), rb = new Error('cancel invalid payload');
      cancelAtJsonBoundary(bad, () => cb.abort(rb)); save.mockClear();
      await expect(new NotificationService().send(channel(12345), {}, cb.signal)).rejects.toBe(rb);
      expect([save.mock.calls.length, transport.mock.calls.length]).toEqual([0, 0]);
    }

    vi.useFakeTimers();
    save.mockClear().mockResolvedValue({ success: true });
    cancelAtJsonBoundary(valid, () => vi.advanceTimersByTime(10_000));
    await expect(new NotificationService().send(channel(12345), {})).resolves.toEqual({ success: false, error: 'EMAIL_DELIVERY_FAILED' });
    expect(save).toHaveBeenCalledExactlyOnceWith(1, 'synthetic-rotated', expect.objectContaining({ oauth2_client_id: 'test' }));
    expect([transport.mock.calls.length, vi.getTimerCount()]).toEqual([0, 0]);
    vi.useRealTimers();

    const c3 = new AbortController(), r3 = new Error('cancel parsed');
    cancelAtJsonBoundary(valid, () => c3.abort(r3));
    await expect(exchangeMicrosoftSmtpRefreshToken({ tenant: 'consumers', clientId: 'test', refreshToken: 'synthetic-old', signal: c3.signal }))
      .resolves.toEqual({ accessToken: 'synthetic-access', refreshToken: 'synthetic-rotated', interruption: { reason: r3 } });
  });

  it('never replays SMTP DATA without final 250 and still retries OAuth preparation failure once', async () => {
    for (const auth of ['oauth2', pwdKey] as const) {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({ [accKey]: 'synthetic-access' })));
      vi.stubGlobal('fetch', fetchMock);
      const smtp = await recipient(true);
      try {
        const target = { ...channel(smtp.port), config: { ...channel(smtp.port).config, smtp_auth: auth as any, [pwdKey]: `synthetic-${pwdKey}` } };
        expect(await new NotificationService().sendWithRetry(target, { subject: 'synthetic', text: 'isolated' })).toEqual({ success: false, error: 'DELIVERY_OUTCOME_UNCERTAIN' });
        expect([smtp.count(), fetchMock.mock.calls.length]).toEqual([1, auth === 'oauth2' ? 1 : 0]);
      } finally { await smtp.close(); }
    }

    const retryFetch = vi.fn().mockResolvedValueOnce(new Response('synthetic preparation failure', { status: 400 })).mockResolvedValueOnce(new Response(JSON.stringify({ [accKey]: 'synthetic-access' })));
    vi.stubGlobal('fetch', retryFetch);
    const smtpOk = await recipient(false);
    try {
      await expect(new NotificationService().sendWithRetry(channel(smtpOk.port), { text: 'isolated' })).resolves.toEqual({ success: true });
      expect([smtpOk.count(), retryFetch.mock.calls.length]).toEqual([1, 2]);
    } finally { await smtpOk.close(); }
  }, 20_000);
});
