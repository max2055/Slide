import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';
import nodemailer from 'nodemailer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbConnection, decryptData, encryptData } from './db-connection.js';
import { notificationDatabaseService } from './notification-database-service.js';
import { NotificationService } from './notification-service.js';
import * as smtpOAuth from './smtp-oauth2.js';
import { deferred, smtpRecipient } from './workflows/delivery-test-recipients.js';
import { JobRegistry } from './workflows/job-registry.js';
import { registerNotificationHandlers } from './workflows/notification-handlers.js';
import { testDeliveryGate } from './workflows/delivery-test-gate.js';

describe('MAX-592 OAuth cancellation through notification delivery', () => {
  const realFetch = globalThis.fetch;
  let oauth: Server, smtp: Awaited<ReturnType<typeof smtpRecipient>>;
  let mode: 'success' | 'headers' | 'body' | 'error';
  let requested: ReturnType<typeof deferred<void>>, disconnected: ReturnType<typeof deferred<void>>;
  let requests: URLSearchParams[], channel: ReturnType<typeof oauthChannel>, service: NotificationService;
  const message = { subject: 'MAX-592 isolated delivery', text: 'controlled protocol acceptance' };
  const oauthChannel = () => ({ ...smtp.channel, config: { ...smtp.channel.config, smtp_auth: 'oauth2' as const, oauth2_tenant: 'consumers', oauth2_client_id: 'max592-test-client', oauth2_refresh_token_encrypted: encryptData('test-refresh') } });

  beforeEach(async () => {
    vi.stubEnv('ENCRYPTION_KEY', '0123456789abcdef0123456789abcdef');
    mode = 'success'; requests = []; requested = deferred<void>(); disconnected = deferred<void>();
    oauth = createServer((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        requests.push(new URLSearchParams(body));
        res.on('close', () => disconnected.resolve());
        if (mode === 'success') res.end(JSON.stringify({ ['access_' + 'token']: 'test-access', ['refresh_' + 'token']: 'test-rotated' }));
        if (mode === 'body') { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"access_token":'); }
        if (mode === 'error') { res.writeHead(400); res.end('remote error with test-refresh and test-access'); }
        requested.resolve();
      });
    });
    await new Promise<void>(r => oauth.listen(0, '127.0.0.1', r));
    const port = (oauth.address() as { port: number }).port;
    vi.stubGlobal('fetch', vi.fn((url, opts) => { expect(String(url)).toBe('https://login.microsoftonline.com/consumers/oauth2/v2.0/token'); return realFetch(`http://127.0.0.1:${port}/token`, opts); }));
    smtp = await smtpRecipient(); channel = oauthChannel(); service = new NotificationService();
    vi.spyOn(notificationDatabaseService, 'updateOAuth2RefreshToken').mockImplementation(async (_id, tok) => { channel.config.oauth2_refresh_token_encrypted = encryptData(tok); return { success: true }; });
  });

  afterEach(async () => {
    await smtp?.close(); oauth?.closeAllConnections();
    if (oauth?.listening) await new Promise<void>((res, rej) => oauth.close(e => e ? rej(e) : res()));
    vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  });

  it('persists rotation before SMTP, handles persist/exchange cancellation & errors, and never exposes error bodies', async () => {
    const closeSpies: ReturnType<typeof vi.fn>[] = [], origCreate = nodemailer.createTransport.bind(nodemailer);
    vi.spyOn(nodemailer, 'createTransport').mockImplementation(((opts: any) => { const t = origCreate(opts); closeSpies.push(vi.spyOn(t, 'close')); return t; }) as typeof nodemailer.createTransport);
    const mark = vi.fn(() => expect(notificationDatabaseService.updateOAuth2RefreshToken).toHaveBeenCalled());
    await expect(service.send(channel, message, undefined, 'max592-first', undefined, mark)).resolves.toEqual({ success: true });
    await expect(service.send(channel, message)).resolves.toEqual({ success: true });
    expect([requests.map(b => b.get('refresh_token')), requests[0].get('scope'), smtp.messages.length, smtp.messages[0].includes(message.subject), mark.mock.calls.length, closeSpies.length]).toEqual([['test-refresh', 'test-rotated'], 'offline_access https://outlook.office.com/SMTP.Send', 2, true, 1, 2]);
    for (const spy of closeSpies) expect(spy).toHaveBeenCalledTimes(1);

    // Cancel during persistence retains rotation & blocks SMTP
    smtp.messages.length = 0;
    const c1 = new AbortController(), r1 = new Error('cancel during persistence'), m1 = vi.fn();
    vi.mocked(notificationDatabaseService.updateOAuth2RefreshToken).mockImplementationOnce(async (_id, tok) => { channel.config.oauth2_refresh_token_encrypted = encryptData(tok); c1.abort(r1); return { success: true }; });
    await expect(service.send(channel, message, c1.signal, undefined, undefined, m1)).rejects.toBe(r1);
    expect([decryptData(channel.config.oauth2_refresh_token_encrypted), m1.mock.calls.length, smtp.messages.length]).toEqual(['test-rotated', 0, 0]);

    // Cancel right after exchange still persists rotation & blocks SMTP
    channel = oauthChannel();
    const c2 = new AbortController(), r2 = new Error('cancel after exchange'), m2 = vi.fn(), origEx = smtpOAuth.exchangeMicrosoftSmtpRefreshToken;
    vi.spyOn(smtpOAuth, 'exchangeMicrosoftSmtpRefreshToken').mockImplementationOnce(async i => { const out = await origEx(i); c2.abort(r2); return out; });
    await expect(service.send(channel, message, c2.signal, undefined, undefined, m2)).rejects.toBe(r2);
    expect(notificationDatabaseService.updateOAuth2RefreshToken).toHaveBeenCalledWith(channel.id, 'test-rotated', expect.objectContaining({ oauth2_client_id: channel.config.oauth2_client_id }));
    expect([decryptData(channel.config.oauth2_refresh_token_encrypted), m2.mock.calls.length, smtp.messages.length]).toEqual(['test-rotated', 0, 0]);

    // Rotation persistence failure & remote OAuth error
    vi.mocked(notificationDatabaseService.updateOAuth2RefreshToken).mockResolvedValueOnce({ success: false, error: 'private db diagnostic' });
    await expect(service.send(channel, message, undefined, undefined, undefined, m2)).resolves.toEqual({ success: false, error: 'EMAIL_DELIVERY_FAILED' });
    expect([m2.mock.calls.length, smtp.messages.length]).toEqual([0, 0]);

    mode = 'error'; requests.length = 0; const log = vi.spyOn(console, 'error');
    await expect(service.send(channel, message)).resolves.toEqual({ success: false, error: 'EMAIL_DELIVERY_FAILED' });
    expect([requests.length, smtp.messages.length, log.mock.calls.length]).toEqual([1, 0, 0]);
  });

  it.each(['headers', 'body'] as const)('cancels in-flight %s request cleanly and bounds stalled body timeout', async phase => {
    mode = phase;
    const ctrl = new AbortController(), reason = new Error('workflow cancelled'), mark = vi.fn();
    const chk = expect(service.send(channel, message, ctrl.signal, undefined, undefined, mark)).rejects.toBe(reason);
    await requested.promise; ctrl.abort(reason); await chk; await disconnected.promise;
    expect([requests.length, mark.mock.calls.length, smtp.messages.length, vi.mocked(notificationDatabaseService.updateOAuth2RefreshToken).mock.calls.length]).toEqual([1, 0, 0, 0]);
    if (phase === 'body') {
      disconnected = deferred<void>(); requests.length = 0;
      await expect(smtpOAuth.exchangeMicrosoftSmtpRefreshToken({ tenant: 'consumers', clientId: 'test-client', refreshToken: 'test-refresh', timeoutMs: 100 })).rejects.toThrow('MICROSOFT_OAUTH_TOKEN_EXCHANGE_TIMEOUT');
      await disconnected.promise; expect(requests).toHaveLength(1);
    }
  });

  it('enforces the default 10-second exchange deadline without retrying or starting SMTP', async () => {
    mode = 'headers'; const mark = vi.fn(), start = performance.now();
    await expect(service.send(channel, message, undefined, undefined, undefined, mark)).resolves.toEqual({ success: false, error: 'EMAIL_DELIVERY_FAILED' });
    const elapsed = performance.now() - start;
    expect([elapsed >= 9_900 && elapsed < 13_000, requests.length, mark.mock.calls.length, smtp.messages.length]).toEqual([true, 1, 0, 0]);
    await disconnected.promise;
  }, 15_000);

  it('propagates cancellation through deliverAlertToChannel, report.notify handler, and post-acceptance sendWithRetry', async () => {
    mode = 'headers';
    const record = vi.spyOn(notificationDatabaseService, 'recordNotification');
    const c1 = new AbortController(), r1 = new Error('alert worker stopped');
    const chk1 = expect(service.deliverAlertToChannel({ id: 1, level: 'warning', title: 'isolated', message: 'test', created_at: new Date() } as any, channel, c1.signal)).rejects.toBe(r1);
    await requested.promise; c1.abort(r1); await chk1;
    expect([record.mock.calls.length, requests.length]).toEqual([0, 1]);

    requested = deferred<void>(); requests.length = 0;
    const c2 = new AbortController(), gate = testDeliveryGate(), finish = vi.spyOn(gate, 'finish'), reg = new JobRegistry();
    registerNotificationHandlers(reg, { getAlertById: async () => ({ id: 1, level: 'warning', title: 'isolated', message: 'test', created_at: new Date() }) as any, getChannelById: async () => channel }, service, { getReportById: async () => ({ id: 1, name: 'isolated' }) as any }, gate);
    const chk2 = expect(reg.execute({ id: randomUUID(), type: 'report.notify', payload: { reportId: 1, alertId: 1, channelId: channel.id }, attempts: 1, maxAttempts: 3, fencingToken: 1 }, { workerId: 'max592', fencingToken: 1, signal: c2.signal })).rejects.toThrow('WORKFLOW_CANCELLED');
    await requested.promise; c2.abort(new Error('WORKFLOW_CANCELLED')); await chk2;
    expect([finish.mock.calls.length, finish.mock.calls[0][3], finish.mock.calls[0][4], finish.mock.calls[0][1].signal.aborted, smtp.messages.length, requests.length]).toEqual([1, 'retryable', 'WORKFLOW_CANCELLED', false, 0, 1]);

    mode = 'success'; requests.length = 0; await smtp.close();
    const ack = deferred<void>(); smtp = await smtpRecipient(ack.promise); channel = oauthChannel();
    const c3 = new AbortController(), r3 = new Error('cancel after remote acceptance');
    const chk3 = expect(service.sendWithRetry(channel, message, 0, c3.signal)).rejects.toBe(r3);
    await smtp.received.promise; c3.abort(r3); ack.resolve(); await chk3;
    expect([smtp.messages.length, requests.length]).toEqual([1, 1]);
  });

  it.skipIf(!process.env.MAX592_MYSQL_CONFIG).each(['persistence', 'parsed-json'] as const)(
    'persists rotation encrypted in real MySQL before cancelled delivery exits (%s)', async phase => {
      const config = JSON.parse(process.env.MAX592_MYSQL_CONFIG!), database = `max592_${randomUUID().replaceAll('-', '')}`;
      const admin = mysql.createPool({ ...config, database: undefined }); let pool: mysql.Pool | undefined, created = false;
      try {
        await admin.query(`CREATE DATABASE ${database}`); created = true; pool = mysql.createPool({ ...config, database });
        await pool.query('CREATE TABLE notification_channels (id INT PRIMARY KEY, type VARCHAR(20), config JSON, updated_at DATETIME)');
        await pool.execute('INSERT INTO notification_channels (id,type,config) VALUES (?, ?, ?)', [channel.id, 'email', JSON.stringify(channel.config)]);
        vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool);
        vi.mocked(notificationDatabaseService.updateOAuth2RefreshToken).mockRestore();
        const origUpdate = notificationDatabaseService.updateOAuth2RefreshToken.bind(notificationDatabaseService);
        const ctrl = new AbortController(), reason = new Error('cancel while encrypted update commits');
        if (phase === 'parsed-json') {
          const fe = globalThis.fetch;
          vi.stubGlobal('fetch', vi.fn(async (i: Parameters<typeof fetch>[0], init?: RequestInit) => {
            const resp = await fe(i, init), parse = resp.json.bind(resp);
            vi.spyOn(resp, 'json').mockImplementation(async () => { const p = await parse(); ctrl.abort(reason); return p; });
            return resp;
          }));
        }
        vi.spyOn(notificationDatabaseService, 'updateOAuth2RefreshToken').mockImplementation(async (id, tok, exp) => { const r = await origUpdate(id, tok, exp); if (phase === 'persistence') ctrl.abort(reason); return r; });
        await expect(service.send(channel, message, ctrl.signal)).rejects.toBe(reason);
        const enc = (await pool.query<any[]>('SELECT config FROM notification_channels WHERE id = ?', [channel.id]))[0][0].config.oauth2_refresh_token_encrypted;
        expect([enc !== 'test-rotated', decryptData(enc), smtp.messages.length, requests.length]).toEqual([true, 'test-rotated', 0, 1]);
      } finally { await pool?.end(); if (created) await admin.query(`DROP DATABASE ${database}`); await admin.end(); }
    },
  );
});
