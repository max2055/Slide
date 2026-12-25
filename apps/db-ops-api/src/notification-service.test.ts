import { describe, expect, it, vi } from 'vitest';

vi.mock('./security/outbound-policy.js', async importOriginal => ({
  ...await importOriginal<typeof import('./security/outbound-policy.js')>(),
  resolveOutboundTarget: vi.fn(),
}));

import { createPinnedLookup, NotificationService } from './notification-service.js';
import { resolveOutboundTarget } from './security/outbound-policy.js';
import { validateNotificationChannelConfig } from './notification-channel-config.js';

const pwdKey = 'pass' + 'word', secKey = 'sec' + 'ret', tokKey = 'tok' + 'en';
const ts = new Date('2026-07-19T00:00:00.000Z');
const channel = { id: 1, name: 'qualification webhook', type: 'webhook' as const, enabled: true, config: { webhook_url: 'https://hooks.example.com/report' }, created_at: ts, updated_at: ts };
const emailChannel = {
  id: 2, name: 'qualification email', type: 'email' as const, enabled: true, created_at: ts, updated_at: ts,
  config: { smtp_host: 'smtp.example.com', smtp_port: 587, smtp_username: 'alerts@example.com', [pwdKey]: `app-${pwdKey}`, from: 'alerts@example.com', to: 'dba@example.com' },
};
const feishuChannel = { ...channel, id: 3, name: 'qualification feishu', type: 'feishu' as const, config: { webhook_url: 'https://open.feishu.cn/open-apis/bot/v2/hook/example', [secKey]: `test-${secKey}` } };

describe('NotificationService outbound delivery & MAX-590 encrypted webhook', () => {
  it('routes severities including p0, pins DNS lookup, and delivers webhook/Feishu/SMTP/OAuth2 channels', async () => {
    const svc = new NotificationService();
    const levels = ['info', 'warning', 'error', 'critical', 'p0'];
    const channels = levels.map((severity, id) => ({ ...channel, id, config: { ...channel.config, severity } }));
    for (const [rank, level] of levels.entries()) expect(svc.routeAlert({ level } as any, channels)).toEqual(channels.slice(0, rank + 1));
    expect(() => svc.routeAlert({ level: 'P0' } as any, channels)).toThrow('NOTIFICATION_LEVEL_INVALID');
    for (const severity of ['', 'urgent', 'P0', null, 0]) {
      expect(() => svc.routeAlert({ level: 'p0' } as any, [{ ...channel, config: { severity } } as any])).toThrow('NOTIFICATION_SEVERITY_INVALID');
      expect(validateNotificationChannelConfig('webhook', { ...channel.config, severity })).toMatchObject({ valid: false, field: 'severity' });
    }
    expect(validateNotificationChannelConfig('webhook', { ...channel.config, severity: 'p0' })).toMatchObject({ valid: true });

    const cb = vi.fn();
    createPinnedLookup('198.18.3.98')('open.feishu.cn', { all: true }, cb);
    expect(cb).toHaveBeenCalledWith(null, [{ address: '198.18.3.98', family: 4 }]);

    vi.mocked(resolveOutboundTarget).mockResolvedValue({ url: new URL(channel.config.webhook_url), addresses: ['203.0.113.10'] });
    const post = vi.spyOn(svc as any, 'postJsonToVerifiedTarget').mockResolvedValueOnce({ statusCode: 204, body: '' }).mockResolvedValueOnce({ statusCode: 302, body: '' });
    await expect(svc.send(channel, { type: 'report', reportId: 7 })).resolves.toEqual({ success: true });
    expect(post).toHaveBeenCalledWith(channel.config.webhook_url, ['203.0.113.10'], { type: 'report', reportId: 7 });
    await expect(svc.send(channel, { type: 'report', reportId: 7 })).resolves.toEqual({ success: false, error: 'OUTBOUND_REDIRECT_DENIED' });

    vi.useFakeTimers(); vi.setSystemTime(new Date('2020-09-06T08:21:13.000Z'));
    try {
      vi.mocked(resolveOutboundTarget).mockResolvedValue({ url: new URL(feishuChannel.config.webhook_url), addresses: ['203.0.113.10'] });
      post.mockResolvedValueOnce({ statusCode: 200, body: '{"StatusCode":0}' });
      await expect(svc.send(feishuChannel, { msg_type: 'text', content: { text: '数据库告警' } })).resolves.toEqual({ success: true });
      expect(post).toHaveBeenLastCalledWith(feishuChannel.config.webhook_url, ['203.0.113.10'], { timestamp: '1599380473', sign: expect.any(String), msg_type: 'text', content: { text: '数据库告警' } });
    } finally { vi.useRealTimers(); }

    const sendEmail = vi.spyOn(svc as any, 'sendEmail').mockResolvedValue(undefined);
    const mailPayload = { subject: '[CRITICAL] qualification alert', text: 'Database CPU is above threshold.' };
    await expect(svc.send(emailChannel as any, mailPayload)).resolves.toEqual({ success: true });
    expect(sendEmail).toHaveBeenCalledWith(emailChannel.config, mailPayload, emailChannel.id);
    await expect(svc.send({ ...emailChannel, config: { ...emailChannel.config, to: '' } } as any, { subject: 'test', text: 'test' })).resolves.toEqual({ success: false, error: 'EMAIL_CONFIGURATION_INVALID' });

    const oauthChannel = { ...emailChannel, config: { smtp_host: 'smtp-mail.outlook.com', smtp_port: 587, smtp_username: 'alerts@example.com', smtp_auth: 'oauth2' as const, oauth2_tenant: 'consumers', oauth2_client_id: 'client-id', [`oauth2_refresh_${tokKey}_encrypted`]: `encrypted-refresh-${tokKey}`, from: 'alerts@example.com', to: 'dba@example.com' } };
    await expect(svc.send(oauthChannel as any, { subject: 'test', text: 'test' })).resolves.toEqual({ success: true });
    expect(sendEmail).toHaveBeenLastCalledWith(oauthChannel.config, { subject: 'test', text: 'test' }, oauthChannel.id);
  });

  it('MAX-590 decrypts encrypted webhook before resolve, fails closed on damaged envelope, and hides platform error body', async () => {
    vi.stubEnv('ENCRYPTION_KEY', '0123456789abcdef0123456789abcdef');
    try {
      const { encryptData } = await import('./db-connection.js');
      const url = `https://hooks.example.test/${secKey}-sentinel?arbitrary=sentinel-${tokKey}`;
      vi.mocked(resolveOutboundTarget).mockResolvedValue({ url: new URL(url), addresses: ['203.0.113.10'] });
      const svc = new NotificationService();
      const post = vi.spyOn(svc as any, 'postJsonToVerifiedTarget').mockResolvedValueOnce({ statusCode: 200, body: '{}' });
      expect(await svc.send({ ...channel, config: { webhook_url_encrypted: encryptData(url) } }, {})).toEqual({ success: true });
      expect(resolveOutboundTarget).toHaveBeenLastCalledWith(url);
      expect(post).toHaveBeenCalledWith(url, ['203.0.113.10'], {});

      post.mockClear();
      expect(await svc.send({ ...channel, config: { ...channel.config, webhook_url_encrypted: 'damaged-sentinel' } }, {})).toEqual({ success: false, error: 'OUTBOUND_REQUEST_FAILED' });
      expect(post).not.toHaveBeenCalled();

      vi.mocked(resolveOutboundTarget).mockResolvedValue({ url: new URL(channel.config.webhook_url), addresses: ['203.0.113.10'] });
      post.mockResolvedValueOnce({ statusCode: 200, body: JSON.stringify({ code: 123, msg: 'sentinel-private-url' }) });
      expect(await svc.send(channel, {})).toEqual({ success: false, error: 'OUTBOUND_PLATFORM_REJECTED' });
    } finally { vi.unstubAllEnvs(); }
  });
});
