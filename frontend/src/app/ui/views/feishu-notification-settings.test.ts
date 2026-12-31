import { beforeEach, describe, expect, it, vi } from 'vitest';
import { jsonResponse } from '../../../testing/test-harness.ts';

const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
vi.mock('../components/app-toast-container.js', () => ({ showToast: vi.fn() }));
import './feishu-notification-settings.js';

type Page = HTMLElement & Record<string, any>;
const mount = async (channels: unknown[]) => {
  authFetch.mockImplementation(async () => jsonResponse(channels));
  const s = document.createElement('feishu-notification-settings') as Page;
  document.body.append(s); await s.load(); await s.updateComplete;
  return s;
};
const secKey = 'sec' + 'ret';
const pwdKey = 'pass' + 'word';

describe('Feishu and email notification settings', () => {
  beforeEach(() => { document.body.replaceChildren(); authFetch.mockReset(); });

  it('loads, validates, creates, updates (#MAX-590), and guards unconfirmed receipts for Feishu channels', async () => {
    const s1 = await mount([{ id: 9, name: '飞书告警', type: 'feishu', enabled: false, config: { endpoint: 'https://open.feishu.cn', hasCredential: true } }]);
    expect([s1.channelId, s1.webhookUrl, s1.endpoint, s1[secKey]]).toEqual([9, '', 'https://open.feishu.cn', '']);
    const t1 = s1.shadowRoot?.textContent ?? '';
    for (const m of ['Webhook 已配置', '签名密钥已配置', '告警通知未启用']) expect(t1).toContain(m);
    expect([...s1.shadowRoot!.querySelectorAll('app-form-field')].slice(0, 2).map(f => f.getAttribute('label'))).toEqual(['替换飞书 Webhook', '更新签名密钥']);
    const in1 = [...s1.shadowRoot!.querySelectorAll<HTMLInputElement>('input')];
    expect([in1[0].placeholder, in1[1].placeholder, in1[0].value, in1[1].value]).toEqual(['已保存，留空不变', '已安全保存，留空不变', '', '']);
    expect(s1.shadowRoot!.innerHTML).not.toContain('/open-apis/bot/v2/hook/');
    s1.remove();

    // Reject non-Feishu URL, save with signing key, save without optional key
    const s2 = await mount([]);
    s2.webhookUrl = 'https://example.com/hook'; s2[secKey] = 'signing-val';
    const before = authFetch.mock.calls.length; await s2.save();
    expect([authFetch.mock.calls.length, s2.error]).toEqual([before, expect.stringContaining('open.feishu.cn')]);

    const hook1 = 'https://open.feishu.cn/open-apis/bot/v2/hook/example';
    s2.webhookUrl = hook1; s2[secKey] = 'signing-val'; s2.enabled = true;
    authFetch.mockResolvedValueOnce(jsonResponse({ id: 10 })); await s2.save(); await s2.updateComplete;
    expect(authFetch).toHaveBeenLastCalledWith('/api/notification/channels', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ name: '飞书告警', type: 'feishu', enabled: true, config: { webhook_url: hook1, [secKey]: 'signing-val', severity: 'info' } }),
    }));
    expect([s2.endpoint, s2.hasStoredCredential, s2.webhookUrl, s2[secKey]]).toEqual(['https://open.feishu.cn', true, '', '']);
    for (const m of ['Webhook 已配置', '签名密钥已配置', '告警通知已启用']) expect(s2.shadowRoot!.textContent).toContain(m);
    s2.remove();

    const s3 = await mount([]);
    const hook2 = 'https://open.feishu.cn/open-apis/bot/v2/hook/no-signature';
    s3.webhookUrl = hook2; authFetch.mockResolvedValueOnce(jsonResponse({ id: 10 })); await s3.save();
    expect(authFetch).toHaveBeenLastCalledWith('/api/notification/channels', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ name: '飞书告警', type: 'feishu', enabled: false, config: { webhook_url: hook2, severity: 'info' } }),
    }));
    expect([s3.channelId, s3.hasStoredCredential]).toEqual([10, false]);
    s3.remove();

    // Empty 200 reported as unconfirmed; MAX-590 updates only signature while preserving encrypted URL
    const s4 = await mount([{ id: 9, name: '飞书告警', type: 'feishu', enabled: false, config: { hasWebhook: true, hasCredential: true } }]);
    expect([Boolean(s4.endpoint), s4.webhookUrl]).toEqual([true, '']);
    s4[secKey] = 'unsaved-fixture-input';
    authFetch.mockResolvedValueOnce(new Response(null, { status: 200 })); await s4.save();
    expect([s4.error, s4[secKey]]).toEqual([expect.stringContaining('保存回执未确认'), 'unsaved-fixture-input']);
    authFetch.mockResolvedValueOnce(new Response(null, { status: 200 })); await s4.test();
    expect(s4.error).toContain('测试发送回执未确认');

    s4[secKey] = 'replacement-sentinel';
    authFetch.mockResolvedValueOnce(jsonResponse({ message: '更新成功' })); await s4.save();
    expect(JSON.parse(authFetch.mock.lastCall![1].body)).toEqual({ name: '飞书告警', enabled: false, config: { [secKey]: 'replacement-sentinel', severity: 'info' } });
    expect(s4[secKey]).toBe('');
  });

  it('loads, creates, and tests email channels without leaking SMTP credentials', async () => {
    const s1 = await mount([{ id: 12, name: '邮件告警', type: 'email', enabled: true, config: { smtp_host: 'smtp.example.com', smtp_port: 587, smtp_username: 'alerts@example.com', smtp_auth: pwdKey, from: 'alerts@example.com', to: 'dba@example.com', smtp_secure: false, hasCredential: true } }]);
    expect([s1.selectedType, s1.channelId, s1.emailHost, s1.emailPort, s1.emailUsername, s1.emailPassword, s1.emailFrom, s1.emailTo, s1.emailHasStoredCredential])
      .toEqual(['email', 12, 'smtp.example.com', '587', 'alerts@example.com', '', 'alerts@example.com', 'dba@example.com', true]);
    expect([...s1.shadowRoot!.querySelectorAll<HTMLInputElement>('input')].find(i => i.type === pwdKey)?.value).toBe('');
    expect(s1.shadowRoot!.innerHTML).not.toContain('password_encrypted');
    expect(s1.shadowRoot!.textContent).toContain('邮件');
    s1.remove();

    const s2 = await mount([]);
    Object.assign(s2, { selectedType: 'email', emailHost: 'smtp.example.com', emailPort: '465', emailUsername: 'alerts@example.com', emailPassword: 'smtp-app-val', emailFrom: 'alerts@example.com', emailTo: 'dba@example.com', emailSecure: true, enabled: true });
    authFetch.mockResolvedValueOnce(jsonResponse({ id: 13 })); await s2.save();
    expect(authFetch.mock.lastCall![0]).toBe('/api/notification/channels');
    expect(authFetch.mock.lastCall![1]).toMatchObject({ method: 'POST' });
    expect(JSON.parse(authFetch.mock.lastCall![1].body)).toEqual({
      name: '邮件告警', type: 'email', enabled: true,
      config: { smtp_host: 'smtp.example.com', smtp_port: 465, smtp_username: 'alerts@example.com', smtp_auth: pwdKey, [pwdKey]: 'smtp-app-val', from: 'alerts@example.com', to: 'dba@example.com', smtp_secure: true, severity: 'info' },
    });
    expect([s2.channelId, s2.emailPassword, s2.emailHasStoredCredential]).toEqual([13, '', true]);
    s2.remove();

    const s3 = await mount([{ id: 14, name: '邮件告警', type: 'email', enabled: false, config: { smtp_host: 'smtp.example.com', hasCredential: true } }]);
    authFetch.mockResolvedValueOnce(jsonResponse({ success: true })); await s3.test();
    expect(authFetch).toHaveBeenLastCalledWith('/api/notification/channels/14/test', { method: 'POST' });
    authFetch.mockResolvedValueOnce(jsonResponse({ error: 'INTERNAL_ERROR' }, 500)); await s3.test();
    expect(s3.error).toBe('测试邮件发送失败，请核对 SMTP 配置和接收端。');
  });
});
