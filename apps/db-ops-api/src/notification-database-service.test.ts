import { beforeEach, describe, expect, it, vi } from 'vitest';

const { execute, encryptData } = vi.hoisted(() => ({ execute: vi.fn(), encryptData: vi.fn((v: string) => `encrypted:${v}`) }));
vi.mock('./db-connection.js', () => ({
  dbConnection: { getPool: () => ({ execute, getConnection: async () => ({ execute, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {} }) }), isConnected: () => true },
  encryptData,
}));

import { notificationDatabaseService } from './notification-database-service.js';

const pwdKey = 'pass' + 'word', secKey = 'sec' + 'ret', refKey = 'oauth2_refresh_' + 'token';

describe('NotificationDatabaseService credentials and ownership', () => {
  beforeEach(() => { execute.mockReset(); encryptData.mockClear(); });

  it('encrypts SMTP/OAuth/webhook secrets on create, preserves/merges omitted fields on update, and enforces CAS on OAuth rotation', async () => {
    execute.mockRejectedValueOnce(new Error('driver details only'));
    expect(await notificationDatabaseService.deleteChannel(9)).toEqual({ success: false, error: 'NOTIFICATION_CHANNEL_DELETE_FAILED' });

    execute.mockResolvedValue([{ insertId: 9 }]);
    expect(await notificationDatabaseService.createChannel({ name: 'mail', type: 'email', config: { smtp_host: 'smtp.example.com', [pwdKey]: 'app-cred' } })).toEqual({ success: true, channelId: 9 });
    const cPwd = JSON.parse(execute.mock.calls[1][1][2]);
    expect([encryptData.mock.calls.at(-1), cPwd.password_encrypted, pwdKey in cPwd]).toEqual([['app-cred'], 'encrypted:app-cred', false]);

    await notificationDatabaseService.createChannel({ name: 'oauth mail', type: 'email', config: { smtp_auth: 'oauth2', [refKey]: 'refresh-val' } });
    const cOAuth = JSON.parse(execute.mock.calls[2][1][2]);
    expect([encryptData.mock.calls.at(-1), cOAuth.oauth2_refresh_token_encrypted, refKey in cOAuth]).toEqual([['refresh-val'], 'encrypted:refresh-val', false]);

    await notificationDatabaseService.createChannel({ name: 'feishu', type: 'feishu', config: { webhook_url: 'https://open.feishu.cn/open-apis/bot/v2/hook/example', [secKey]: 'signing-val' } });
    const cHook = JSON.parse(execute.mock.calls[3][1][2]);
    expect([encryptData.mock.calls.at(-1), cHook.secret_encrypted, secKey in cHook]).toEqual([['signing-val'], 'encrypted:signing-val', false]);

    // Preserve omitted password / OAuth token / merged SMTP fields on update
    execute.mockReset(); encryptData.mockClear();
    execute.mockResolvedValueOnce([[{ type: 'email', config: JSON.stringify({ password_encrypted: 'encrypted:old-pwd', smtp_host: 'smtp.old.example' }) }]]).mockResolvedValueOnce([{ affectedRows: 1 }]);
    expect(await notificationDatabaseService.updateChannel(9, { config: { smtp_host: 'smtp.new.example' } })).toEqual({ success: true });
    expect([JSON.parse(execute.mock.calls[1][1][0]), encryptData.mock.calls.length]).toEqual([expect.objectContaining({ smtp_host: 'smtp.new.example', password_encrypted: 'encrypted:old-pwd' }), 0]);

    execute.mockReset();
    execute.mockResolvedValueOnce([[{ type: 'email', config: JSON.stringify({ smtp_host: 'smtp.old.example', smtp_port: 587, smtp_username: 'alerts@example.com', smtp_auth: 'oauth2', oauth2_tenant: 'common', oauth2_client_id: 'old-client', oauth2_refresh_token_encrypted: 'encrypted:old-refresh', from: 'alerts@example.com', to: 'dba@example.com', severity: 'info' }) }]]).mockResolvedValueOnce([{ affectedRows: 1 }]);
    expect(await notificationDatabaseService.updateChannel(10, { config: { smtp_port: 2525, oauth2_client_id: 'new-client' } })).toEqual({ success: true });
    expect(JSON.parse(execute.mock.calls[1][1][0])).toMatchObject({ smtp_host: 'smtp.old.example', smtp_port: 2525, smtp_username: 'alerts@example.com', smtp_auth: 'oauth2', oauth2_tenant: 'common', oauth2_client_id: 'new-client', oauth2_refresh_token_encrypted: 'encrypted:old-refresh', from: 'alerts@example.com', to: 'dba@example.com' });

    // OAuth rotation atomic CAS + F1 refusal / lost CAS / error handling
    execute.mockReset(); encryptData.mockClear();
    execute.mockResolvedValueOnce([{ affectedRows: 1 }]);
    expect(await notificationDatabaseService.updateOAuth2RefreshToken(10, 'rotated-val', { smtp_auth: 'oauth2', oauth2_refresh_token_encrypted: 'original' })).toEqual({ success: true });
    expect(execute).toHaveBeenCalledWith(expect.stringContaining("JSON_SET(config, '$.oauth2_refresh_token_encrypted', ?)"), ['encrypted:rotated-val', 10, ...Array(9).fill(JSON.stringify({ smtp_auth: 'oauth2', oauth2_refresh_token_encrypted: 'original' }))]);

    execute.mockReset();
    expect(await notificationDatabaseService.updateOAuth2RefreshToken(10, 'sentinel-rotation', {})).toEqual({ success: false, error: 'NOTIFICATION_CREDENTIAL_CHANGED' });
    expect(execute).not.toHaveBeenCalled();
    execute.mockResolvedValueOnce([{ affectedRows: 0 }]);
    expect(await notificationDatabaseService.updateOAuth2RefreshToken(10, 'sentinel-rotation', { oauth2_refresh_token_encrypted: 'original' })).toEqual({ success: false, error: 'NOTIFICATION_CREDENTIAL_CHANGED' });
    execute.mockRejectedValueOnce(new Error('sentinel-private-SQL-diagnostic'));
    expect(await notificationDatabaseService.updateOAuth2RefreshToken(10, 'sentinel-rotation', { oauth2_refresh_token_encrypted: 'original' })).toEqual({ success: false, error: 'NOTIFICATION_CREDENTIAL_UPDATE_FAILED' });
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('MAX-590 #296/#342 isolates credentials across type switches, explicit clears, webhook URLs, and safe error logging', async () => {
    const legacy = { webhook_url_encrypted: 'encrypted:old-url', secret_encrypted: 'encrypted:old-secret', password_encrypted: 'encrypted:old-pwd', oauth2_refresh_token_encrypted: 'encrypted:old-refresh', smtp_host: 'smtp.example.test', unknownSecretAlias: 'sentinel-never-store' };
    const upd = async (type: string, data: Record<string, unknown>) => {
      execute.mockReset().mockResolvedValueOnce([[{ type, config: legacy }]]).mockResolvedValueOnce([{ affectedRows: 1 }]);
      expect(await notificationDatabaseService.updateChannel(9, data)).toEqual({ success: true });
      return JSON.parse(execute.mock.calls[1][1].find((a: unknown) => typeof a === 'string' && a.startsWith('{')));
    };

    for (const type of ['webhook', 'feishu', 'dingtalk', 'wecom']) {
      execute.mockReset().mockResolvedValue([{ insertId: 9 }]);
      const url = 'https://hooks.example.test/sentinel-private-path?ArbitraryName=sentinel-bearer';
      await notificationDatabaseService.createChannel({ name: type, type, config: { webhook_url: url, unknownSecretAlias: 'sentinel-never-store' } });
      expect(JSON.parse(execute.mock.calls[0][1][2])).toEqual({ webhook_url_encrypted: 'encrypted:' + url });
    }
    expect(await upd('email', { type: 'webhook', config: { webhook_url: 'https://hooks.example.test/new', smtp_host: 'irrelevant', [pwdKey]: 'irrelevant', unknownSecretAlias: 'irrelevant' } })).toEqual({ webhook_url_encrypted: 'encrypted:https://hooks.example.test/new' });
    expect(await upd('webhook', { type: 'email', config: { smtp_host: 'smtp.new.test', [pwdKey]: 'new-cred', webhook_url: 'https://irrelevant.test', [secKey]: 'irrelevant' } })).toEqual({ smtp_host: 'smtp.new.test', password_encrypted: 'encrypted:new-cred' });
    expect(await upd('email', { type: 'webhook' })).toEqual({});
    expect(await upd('webhook', { config: { severity: 'p0' } })).toEqual({ webhook_url_encrypted: legacy.webhook_url_encrypted, secret_encrypted: legacy.secret_encrypted, severity: 'p0' });
    for (const empty of ['', null]) {
      expect(await upd('webhook', { config: { webhook_url: empty, [secKey]: empty } })).toEqual({});
      expect(await upd('email', { config: { [pwdKey]: empty, [refKey]: empty } })).toEqual({ smtp_host: legacy.smtp_host });
    }

    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      execute.mockReset().mockRejectedValueOnce(new Error('sentinel-private-path encrypted:old-url'));
      expect(await notificationDatabaseService.createChannel({ name: 'failing', type: 'webhook', config: {} })).toEqual({ success: false, error: 'NOTIFICATION_CHANNEL_CREATE_FAILED' });
      expect([execute.mock.calls.length, JSON.stringify(log.mock.calls).includes('sentinel')]).toEqual([1, false]);
    } finally { log.mockRestore(); }
  });
});
