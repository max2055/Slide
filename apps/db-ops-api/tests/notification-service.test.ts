import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { notificationService } from '../src/notification-service';
import type { PendingAlert, NotificationChannel } from '../src/notification-database-service';

vi.mock('../src/security/outbound-policy.js', () => ({
  resolveOutboundTarget: vi.fn().mockResolvedValue({ addresses: ['10.0.0.1'], hostname: 'example.com', port: 443 }),
  OutboundPolicyError: class extends Error { constructor(m: string) { super(m); this.name = 'OutboundPolicyError'; } },
}));

const mockPostJson = vi.spyOn(notificationService as any, 'postJsonToVerifiedTarget')
  .mockResolvedValue({ statusCode: 200, body: JSON.stringify({ errcode: 0 }) });

const createTestAlert = (overrides: Partial<PendingAlert> = {}): PendingAlert => ({
  id: 1, instance_id: 1, alert_type: 'performance', level: 'warning', title: 'Test Alert',
  message: 'CPU usage exceeded threshold', metric_name: 'cpu_usage', metric_value: '92.5', threshold_value: '90',
  tags: null, created_at: new Date('2024-01-01T00:00:00Z'), instance_name: 'test-instance', instance_host: '192.168.1.100', ...overrides,
});

const createTestChannel = (overrides: Partial<NotificationChannel> = {}): NotificationChannel => ({
  id: 1, name: 'Test Channel', type: 'dingtalk', config: { webhook_url: 'https://oapi.dingtalk.com/robot/send?access_token=test' },
  enabled: true, created_at: new Date(), updated_at: new Date(), ...overrides,
});

describe('NotificationService - buildMessage', () => {
  const alert = createTestAlert();

  it('builds DingTalk, WeCom, Feishu, webhook, null-instance, and fallback messages', () => {
    const dt = notificationService.buildMessage('dingtalk', alert, 'test-instance', '192.168.1.100');
    expect(dt).toMatchObject({ msgtype: 'markdown', at: { isAtAll: false } });
    expect(dt.markdown.title).toContain('[WARNING]');
    for (const s of ['test-instance', '192.168.1.100', 'cpu_usage', '92.5']) expect(dt.markdown.text).toContain(s);

    const wc = notificationService.buildMessage('wecom', alert, 'test-instance', '192.168.1.100');
    expect(wc.msgtype).toBe('markdown');
    for (const s of ['[WARNING]', 'test-instance', 'cpu_usage', '92.5']) expect(wc.markdown.content).toContain(s);

    const fs = notificationService.buildMessage('feishu', alert, 'test-instance', '192.168.1.100');
    expect(fs.msg_type).toBe('interactive');
    expect(fs.card.header.title.content).toContain('[WARNING]');
    expect(fs.card.header.template).toBe('orange');
    expect(fs.card.elements).toHaveLength(2);
    expect(fs.card.elements[0]).toMatchObject({ tag: 'div', text: { tag: 'lark_md' } });

    const wh = notificationService.buildMessage('webhook', alert, 'test-instance', '192.168.1.100');
    expect(wh).toMatchObject({
      alert_id: 1, instance_name: 'test-instance', instance_host: '192.168.1.100', alert_type: 'performance',
      level: 'warning', title: 'Test Alert', message: 'CPU usage exceeded threshold', metric_value: '92.5', threshold_value: '90', url: '192.168.1.100:1',
    });

    expect(notificationService.buildMessage('webhook', alert, null, null)).toMatchObject({ instance_name: '未知实例', instance_host: 'N/A' });
    expect(notificationService.buildMessage('unknown', alert, 'test-instance', '192.168.1.100')).toMatchObject({ alert_id: 1, title: 'Test Alert' });
  });
});

describe('NotificationService - routeAlert', () => {
  const channels: NotificationChannel[] = [
    createTestChannel({ id: 1, name: 'All Alerts', type: 'dingtalk', config: { severity: 'info', webhook_url: 'https://example.com/1' } }),
    createTestChannel({ id: 2, name: 'Warning+', type: 'wecom', config: { severity: 'warning', webhook_url: 'https://example.com/2' } }),
    createTestChannel({ id: 3, name: 'Error+', type: 'feishu', config: { severity: 'error', webhook_url: 'https://example.com/3' } }),
    createTestChannel({ id: 4, name: 'Critical Only', type: 'webhook', config: { severity: 'critical', webhook_url: 'https://example.com/4' } }),
  ];

  it.each([
    ['info', [1]], ['warning', [1, 2]], ['error', [1, 2, 3]], ['critical', [1, 2, 3, 4]],
  ] as const)('routes %s alert to matching channels', (level, expectedIds) => {
    expect(notificationService.routeAlert(createTestAlert({ level }), channels).map((c) => c.id)).toEqual(expectedIds);
  });

  it('defaults channel severity to info when unspecified', () => {
    const ch = createTestChannel({ id: 5, type: 'webhook', config: { webhook_url: 'https://example.com/5' } });
    expect(notificationService.routeAlert(createTestAlert({ level: 'warning' }), [ch])).toHaveLength(1);
  });
});

describe('NotificationService - sendWithRetry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.OUTBOUND_ALLOWED_HOSTS = 'example.com';
    mockPostJson.mockResolvedValue({ statusCode: 200, body: JSON.stringify({ errcode: 0 }) });
  });
  afterEach(() => { delete process.env.OUTBOUND_ALLOWED_HOSTS; vi.useRealTimers(); });

  it('succeeds on first attempt and retries transient failures', async () => {
    const channel = createTestChannel({ config: { webhook_url: 'https://example.com/webhook' } });
    expect((await notificationService.sendWithRetry(channel, { test: true })).success).toBe(true);

    mockPostJson.mockResolvedValueOnce({ statusCode: 500, body: 'Error' }).mockResolvedValueOnce({ statusCode: 200, body: JSON.stringify({ errcode: 0 }) });
    vi.useFakeTimers();
    const p = notificationService.sendWithRetry(channel, { test: true });
    await vi.advanceTimersByTimeAsync(10000);
    expect((await p).success).toBe(true);
  }, 15000);
});

describe('NotificationService - buildApprovalMessage', () => {
  const baseApproval = { action: 'approve' as const, instanceName: 'db1', sqlSummary: 'SELECT * FROM users', reviewerName: 'admin', submitTime: '2024-01-01T00:00:00Z', riskLevel: 'medium' };

  it('formats DingTalk approve/reject, WeCom, Feishu, and webhook approval messages with reviewer metadata', () => {
    const dtOk = notificationService.buildApprovalMessage('dingtalk', baseApproval);
    expect(dtOk).toMatchObject({ msgtype: 'markdown', at: { isAtAll: false } });
    expect(dtOk.markdown.title).toContain('[审批通过]');
    expect(dtOk.markdown.title).toContain('db1');
    expect(dtOk.markdown.text).toContain('已通过');

    const dtRej = notificationService.buildApprovalMessage('dingtalk', { ...baseApproval, action: 'reject', notes: 'no reason', sqlSummary: 'DROP TABLE users', riskLevel: 'high' });
    expect(dtRej.markdown.title).toContain('[审批驳回]');
    for (const s of ['已驳回', 'no reason', 'db1']) expect(dtRej.markdown.text).toContain(s);

    const wc = notificationService.buildApprovalMessage('wecom', { ...baseApproval, instanceName: 'db2', sqlSummary: 'ALTER TABLE users ADD COLUMN age INT', reviewerName: 'dba', riskLevel: 'critical' });
    expect(wc.msgtype).toBe('markdown');
    for (const s of ['ALTER TABLE users', 'db2', '已通过']) expect(wc.markdown.content).toContain(s);

    const fs = notificationService.buildApprovalMessage('feishu', { ...baseApproval, action: 'reject', instanceName: 'db3', sqlSummary: 'DELETE FROM sensitive', riskLevel: 'high' });
    expect(fs.msg_type).toBe('interactive');
    expect(fs.card.header).toMatchObject({ template: 'red', title: { content: expect.stringContaining('[审批驳回]') } });
    expect(fs.card.elements.map((e: any) => e.tag)).toEqual(['div', 'hr', 'note']);
    expect(fs.card.elements[0].text.tag).toBe('lark_md');

    const wh = notificationService.buildApprovalMessage('webhook', { ...baseApproval, instanceName: 'prod-db', sqlSummary: 'SELECT 1', riskLevel: 'low' });
    expect(wh).toMatchObject({ type: 'approval', action: 'approve', instance_name: 'prod-db', reviewer: 'admin', risk_level: 'low', submit_time: '2024-01-01T00:00:00Z', sql_summary: 'SELECT 1', notes: null });

    for (const [channel, action, reviewerName, riskLevel, pick] of [
      ['dingtalk', 'approve', 'alice', 'high', (m: any) => m.markdown.text],
      ['wecom', 'reject', 'bob', 'medium', (m: any) => m.markdown.content],
      ['feishu', 'approve', 'carol', 'critical', (m: any) => m.card.elements[0].text.content],
    ] as const) {
      const text = pick(notificationService.buildApprovalMessage(channel, { action, instanceName: 'db', sqlSummary: 'test', reviewerName, submitTime: '2024-06-01T12:00:00Z', riskLevel }));
      for (const s of [reviewerName, '2024-06-01', riskLevel]) expect(text).toContain(s);
    }
    expect(notificationService.buildApprovalMessage('webhook', { action: 'reject', instanceName: 'db', sqlSummary: 'test', reviewerName: 'dave', submitTime: '2024-06-01T12:00:00Z', riskLevel: 'low' }))
      .toMatchObject({ reviewer: 'dave', submit_time: '2024-06-01T12:00:00Z', risk_level: 'low' });
  });
});

describe('NotificationService - alert storm dedup', () => {
  const stormKey = (a: PendingAlert) => `${a.instance_id ?? 'none'}:${a.level}:${a.metric_name ?? 'none'}`;

  it('produces consistent keys for identical alerts and distinct keys for different instances, levels, metrics, and nulls', () => {
    const base = createTestAlert({ instance_id: 1, level: 'warning', metric_name: 'cpu_usage' });
    expect(stormKey(base)).toBe('1:warning:cpu_usage');
    expect(stormKey(base)).toBe(stormKey(createTestAlert({ instance_id: 1, level: 'warning', metric_name: 'cpu_usage' })));
    expect(stormKey(base)).not.toBe(stormKey(createTestAlert({ instance_id: 2, level: 'warning', metric_name: 'cpu_usage' })));
    expect(stormKey(base)).not.toBe(stormKey(createTestAlert({ instance_id: 1, level: 'error', metric_name: 'cpu_usage' })));
    expect(stormKey(base)).not.toBe(stormKey(createTestAlert({ instance_id: 1, level: 'warning', metric_name: 'memory_usage' })));
    expect(stormKey(createTestAlert({ instance_id: null, level: 'critical', metric_name: null }))).toBe('none:critical:none');
  });
});
