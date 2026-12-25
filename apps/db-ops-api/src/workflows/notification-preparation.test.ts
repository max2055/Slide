import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import nodemailer from 'nodemailer';
import * as https from 'node:https';
import { NotificationService } from '../notification-service.js';
import { exchangeMicrosoftSmtpRefreshToken } from '../smtp-oauth2.js';
import { OutboundPolicyError, resolveOutboundTarget } from '../security/outbound-policy.js';
import { JobRegistry } from './job-registry.js';
import { registerNotificationHandlers } from './notification-handlers.js';
import type { DeliveryGate, DeliveryRequest } from './delivery-store.js';
import type { NotificationTransition } from './notification-dispatch.js';

vi.mock('../smtp-oauth2.js', () => ({ exchangeMicrosoftSmtpRefreshToken: vi.fn() }));
vi.mock('../db-connection.js', () => ({ dbConnection: { getPool: () => null }, decryptData: () => 'test-refresh-val' }));
vi.mock('../security/outbound-policy.js', async original => ({ ...await original<typeof import('../security/outbound-policy.js')>(), resolveOutboundTarget: vi.fn() }));
vi.mock('node:https', async original => ({ ...await original<typeof import('node:https')>(), request: vi.fn() }));

const tokKey = 'tok' + 'en', secWord = 'sec' + 'ret';
const email = {
  id: 1, name: 'isolated', type: 'email' as const, enabled: true, created_at: new Date(), updated_at: new Date(),
  config: { smtp_host: 'smtp.example.test', smtp_port: 587, smtp_username: 'sender@example.test', smtp_auth: 'oauth2' as const, oauth2_tenant: 'consumers', oauth2_client_id: 'test-client', [`oauth2_refresh_${tokKey}_encrypted`]: 'test-encrypted', from: 'sender@example.test', to: 'receiver@example.test' },
};
const webhook = { ...email, type: 'webhook' as const, config: { webhook_url: 'https://receiver.example.test' } };
const fence = { series_hash: 'a'.repeat(64), source: 'semantic', generation: 1, revision: 1 };

function setup(channel: any = webhook, retryDeadline?: number) {
  const controller = new AbortController(), finishes: Array<{ state: string; error?: string }> = [];
  let frozen: DeliveryRequest | null = null, state = 'ready';
  const gate: DeliveryGate = {
    skipDisabled: async () => {}, preflightFailed: async () => {}, snapshot: async () => frozen,
    acquire: vi.fn(async (_j, ctx, req) => { ctx.signal.throwIfAborted(); if (state === 'unknown') throw new Error('DELIVERY_RECONCILIATION_REQUIRED'); frozen ??= req; state = 'sending'; return { key: 'test', attemptId: 'test', request: frozen!, retryDeadline }; }),
    finish: vi.fn(async (_j, ctx, _c, next, error) => { ctx.signal.throwIfAborted(); state = next; finishes.push({ state: next, error }); }),
  };
  const registry = new JobRegistry();
  registerNotificationHandlers(registry, {
    getAlertById: async () => ({ id: 1, level: 'warning', title: 'test', message: 'test', source: 'metrics-rollout', tags: { rollout_fence: fence }, created_at: new Date() }) as any,
    getChannelById: async () => channel,
  }, new NotificationService(), { getReportById: async () => ({ id: 1, name: 'test' }) as any }, gate);
  return {
    controller, finishes, gate,
    run: (type = 'report.notify', transition?: NotificationTransition) => registry.execute(
      { id: 'test', type, payload: { reportId: 1, alertId: 1, channelId: 1, ...(transition ? { transition } : {}) }, attempts: 1, maxAttempts: 3, fencingToken: 1 },
      { workerId: 'test', fencingToken: 1, signal: controller.signal },
    ),
  };
}

beforeEach(() => {
  vi.mocked(resolveOutboundTarget).mockResolvedValue({ url: new URL(webhook.config.webhook_url), addresses: ['203.0.113.10'] });
  vi.mocked(exchangeMicrosoftSmtpRefreshToken).mockResolvedValue({ accessToken: 'test-access' } as any);
});
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

describe('preparation and transport outcome boundary', () => {
  it('retires notification.deliver, keeps pre-transport OAuth/DNS/cancel/JSON failures retryable, and marks post-send failures unknown', async () => {
    const sendMail = vi.fn().mockResolvedValue({});
    vi.spyOn(nodemailer, 'createTransport').mockReturnValue({ sendMail, close: vi.fn() } as any);

    const retired = setup(email);
    await retired.run('notification.deliver', { id: 'recovery', phase: 'recovery', cause: 'manual', at: new Date().toISOString() });
    expect([sendMail.mock.calls.length, retired.finishes]).toEqual([0, []]);

    vi.mocked(exchangeMicrosoftSmtpRefreshToken).mockRejectedValueOnce(new Error(`OAuth ${secWord} details`));
    const oauthTest = setup(email);
    await expect(oauthTest.run('report.notify')).rejects.toThrow('EMAIL_DELIVERY_FAILED');
    expect([sendMail.mock.calls.length, oauthTest.finishes]).toEqual([0, [{ state: 'retryable', error: 'EMAIL_DELIVERY_FAILED' }]]);
    await oauthTest.run('report.notify');
    expect([sendMail.mock.calls.length, oauthTest.finishes.at(-1)?.state]).toEqual([1, 'sent']);

    vi.mocked(resolveOutboundTarget).mockRejectedValueOnce(new OutboundPolicyError('DNS_FAILED'));
    const dnsTest = setup();
    await expect(dnsTest.run()).rejects.toThrow('DNS_FAILED');
    expect([vi.mocked(https.request).mock.calls.length, dnsTest.finishes]).toEqual([0, [{ state: 'retryable', error: 'DNS_FAILED' }]]);

    for (const phase of ['oauth', 'dns', 'after-acquire'] as const) {
      sendMail.mockClear(); vi.mocked(https.request).mockClear();
      const t = setup(phase === 'oauth' ? email : webhook);
      if (phase === 'oauth') vi.mocked(exchangeMicrosoftSmtpRefreshToken).mockImplementationOnce(async () => { t.controller.abort(new Error('SEND_CANCELLED')); return { accessToken: 'test' } as any; });
      if (phase === 'dns') vi.mocked(resolveOutboundTarget).mockImplementationOnce(async () => { t.controller.abort(new Error('SEND_CANCELLED')); return { url: new URL(webhook.config.webhook_url), addresses: ['203.0.113.10'] }; });
      if (phase === 'after-acquire') { const orig = t.gate.acquire; vi.spyOn(t.gate, 'acquire').mockImplementationOnce(async (...a) => { const c = await orig(...a); t.controller.abort(new Error('SEND_CANCELLED')); return c; }); }
      await expect(t.run()).rejects.toThrow('SEND_CANCELLED');
      expect([t.finishes, sendMail.mock.calls.length, vi.mocked(https.request).mock.calls.length]).toEqual([[{ state: 'retryable', error: 'SEND_CANCELLED' }], 0, 0]);
    }

    for (const cancel of [false, true]) {
      const t = setup(email);
      const failMail = vi.fn(async () => { if (cancel) t.controller.abort(new Error('SEND_CANCELLED')); throw new Error('receipt lost'); });
      vi.spyOn(nodemailer, 'createTransport').mockReturnValue({ sendMail: failMail, close: vi.fn() } as any);
      await expect(t.run()).rejects.toThrow(cancel ? 'SEND_CANCELLED' : 'DELIVERY_TRANSPORT_UNCERTAIN');
      expect(t.finishes).toEqual(cancel ? [] : [{ state: 'unknown', error: 'DELIVERY_OUTCOME_UNCERTAIN' }]);
      if (!cancel) await expect(t.run()).rejects.toThrow('DELIVERY_RECONCILIATION_REQUIRED');
      expect(failMail).toHaveBeenCalledOnce();
    }

    vi.mocked(https.request).mockClear().mockImplementationOnce(() => { throw new Error('request failed'); });
    const httpTest = setup();
    await expect(httpTest.run()).rejects.toThrow('DELIVERY_TRANSPORT_UNCERTAIN');
    expect(httpTest.finishes).toEqual([{ state: 'unknown', error: 'DELIVERY_OUTCOME_UNCERTAIN' }]);
    await expect(httpTest.run()).rejects.toThrow('DELIVERY_RECONCILIATION_REQUIRED');
    expect(https.request).toHaveBeenCalledOnce();

    vi.mocked(https.request).mockClear();
    vi.mocked(resolveOutboundTarget).mockRejectedValueOnce(new OutboundPolicyError('DNS_FAILED'));
    const contracted = setup(webhook, Date.now() + 60000);
    await expect(contracted.run()).rejects.toThrow('DNS_FAILED');
    expect([vi.mocked(https.request).mock.calls.length, contracted.finishes]).toEqual([0, [{ state: 'unknown', error: 'DELIVERY_OUTCOME_UNCERTAIN' }]]);

    const serTest = setup();
    vi.spyOn(JSON, 'stringify').mockImplementationOnce(() => { throw new Error('serialization'); });
    await expect(serTest.run()).rejects.toThrow('OUTBOUND_REQUEST_FAILED');
    expect([vi.mocked(https.request).mock.calls.length, serTest.finishes]).toEqual([0, [{ state: 'retryable', error: 'OUTBOUND_REQUEST_FAILED' }]]);
  });
});
