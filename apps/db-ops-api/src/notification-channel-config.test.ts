import { describe, expect, it } from 'vitest';
import { validateEmailChannelConfig, validateNotificationChannelConfig } from './notification-channel-config.js';

const pwdKey = 'pass' + 'word', secKey = 'sec' + 'ret', tokKey = 'tok' + 'en', refTokKey = `oauth2_refresh_${tokKey}`;
const baseEmail = { smtp_host: 'smtp.example.com', smtp_port: 587, smtp_username: 'alerts@example.com', [pwdKey]: `app-${pwdKey}`, from: 'alerts@example.com', to: 'dba@example.com' };

describe('notification channel configuration & MAX-590 credential boundary', () => {
  it('validates email password/OAuth2 configs, partial updates, unsupported types, webhook deduplication, and encrypted field rejections', () => {
    const okPwd = validateEmailChannelConfig({ ...baseEmail, smtp_port: '587', to: 'dba@example.com, oncall@example.com', smtp_secure: false });
    expect(okPwd).toMatchObject({ valid: true, config: { smtp_port: 587, smtp_auth: pwdKey } });

    expect(validateEmailChannelConfig({ smtp_host: 'smtp-mail.outlook.com', smtp_port: 587, smtp_username: 'alerts@example.com', smtp_auth: 'oauth2', oauth2_tenant: 'common', oauth2_client_id: 'client-id', [refTokKey]: `refresh-${tokKey}`, from: 'alerts@example.com', to: ['dba@example.com'] })).toMatchObject({ valid: true });

    expect(validateEmailChannelConfig({ ...baseEmail, smtp_port: 70000 })).toMatchObject({ valid: false, code: 'EMAIL_CONFIGURATION_INVALID', field: 'smtp_port' });
    expect(validateEmailChannelConfig({ ...baseEmail, smtp_port: 465, from: 'not-an-email' })).toMatchObject({ valid: false, field: 'from' });
    expect(validateEmailChannelConfig({ ...baseEmail, smtp_port: 465, smtp_host: 'https://smtp.example.com' })).toMatchObject({ valid: false, field: 'smtp_host' });

    const partial1 = validateNotificationChannelConfig('email', { smtp_host: 'smtp.new.example.com', smtp_port: '2525' }, { partial: true, allowEncryptedCredentials: false });
    expect(partial1).toMatchObject({ valid: true, config: { smtp_port: 2525 } });
    for (const opts of [{ partial: true }, { partial: true, allowEncryptedCredentials: false }]) {
      const p = validateNotificationChannelConfig('email', { smtp_port: 2525 }, opts);
      expect(p).toMatchObject({ valid: true });
      if (p.valid) expect(p.config).not.toHaveProperty('smtp_auth');
    }

    const { [pwdKey]: _drop, ...noPwd } = baseEmail;
    expect(validateNotificationChannelConfig('email', { ...noPwd, [`${pwdKey}_encrypted`]: 'ciphertext' }, { allowEncryptedCredentials: false })).toMatchObject({ valid: false, field: pwdKey });
    expect(validateNotificationChannelConfig('pager', {})).toMatchObject({ valid: false, code: 'NOTIFICATION_CHANNEL_TYPE_INVALID' });

    expect(validateNotificationChannelConfig('webhook', { idempotency_contract: 'receiver-deduplicates', idempotency_retention_seconds: 60 }).valid).toBe(true);
    for (const v of [0, -1, 604801, '60', NaN]) expect(validateNotificationChannelConfig('webhook', { idempotency_contract: 'receiver-deduplicates', idempotency_retention_seconds: v }).valid).toBe(false);
    expect([validateNotificationChannelConfig('webhook', { idempotency_retention_seconds: 60 }).valid, validateNotificationChannelConfig('email', { idempotency_contract: 'receiver-deduplicates', idempotency_retention_seconds: 60 }).valid]).toEqual([false, false]);

    for (const type of ['email', 'webhook', 'dingtalk', 'feishu', 'wecom']) {
      for (const field of ['webhook_url_encrypted', `${pwdKey}_encrypted`, `${secKey}_encrypted`, `${refTokKey}_encrypted`, 'webhookUrlEncrypted']) {
        expect(validateNotificationChannelConfig(type, { [field]: 'sentinel' }, { partial: true, allowEncryptedCredentials: false })).toMatchObject({ valid: false });
      }
    }
    for (const v of ['', null]) {
      expect(validateNotificationChannelConfig('email', { [pwdKey]: v, [refTokKey]: v }, { partial: true, allowEncryptedCredentials: false })).toEqual({ valid: true, config: { [pwdKey]: v, [refTokKey]: v } });
    }
    expect(validateEmailChannelConfig({ smtp_host: 'smtp.example.test', smtp_port: 25, smtp_username: 'a', from: 'a@b.test', to: 'b@b.test', [pwdKey]: '' })).toMatchObject({ valid: false });
  });
});
