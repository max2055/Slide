import { describe, it, expect } from 'vitest';
import { notificationService } from '../src/notification-service';
import type { PendingAlert } from '../src/notification-database-service';

const createTestAlert = (overrides: Partial<PendingAlert> = {}): PendingAlert => ({
  id: 42, instance_id: 5, alert_type: 'performance', level: 'critical', title: 'CPU 使用率过高',
  message: 'CPU 使用率持续超过 95%，建议立即排查', metric_name: 'cpu_usage', metric_value: '96.8', threshold_value: '95',
  tags: null, created_at: new Date('2024-06-15T10:30:00Z'), instance_name: 'prod-mysql-01', instance_host: '10.0.1.50', ...overrides,
});

const PLACEHOLDERS = ['{alert_id}', '{alert_title}', '{alert_level}', '{alert_type}', '{instance_name}', '{instance_host}', '{metric_name}', '{metric_value}', '{threshold}', '{created_at}'];

describe('Notification message formats and template substitution', () => {
  it('formats DingTalk markdown structure, level title, key fields, and defaults', () => {
    const alert = createTestAlert();
    const msg = notificationService.buildMessage('dingtalk', alert, alert.instance_name, alert.instance_host);
    expect(msg).toMatchObject({ msgtype: 'markdown', at: { isAtAll: false } });
    expect(typeof msg.markdown.title).toBe('string');
    for (const s of ['prod-mysql-01', '10.0.1.50', 'performance', 'cpu_usage', '96.8', '95', 'CPU 使用率持续超过 95%']) expect(msg.markdown.text).toContain(s);
    expect(notificationService.buildMessage('dingtalk', createTestAlert({ level: 'error' })).markdown.title).toContain('[ERROR]');
    const nullInst = notificationService.buildMessage('dingtalk', alert, null, null);
    expect(nullInst.markdown.text).toContain('未知实例');
    expect(nullInst.markdown.text).toContain('N/A');
  });

  it('formats WeCom markdown structure, level, and key fields', () => {
    const alert = createTestAlert();
    const msg = notificationService.buildMessage('wecom', alert, alert.instance_name, alert.instance_host);
    expect(msg.msgtype).toBe('markdown');
    for (const s of ['prod-mysql-01', '10.0.1.50', 'cpu_usage', '96.8', '95']) expect(msg.markdown.content).toContain(s);
    expect(notificationService.buildMessage('wecom', createTestAlert({ level: 'warning' })).markdown.content).toContain('[WARNING]');
  });

  it('formats Feishu interactive cards with level colors and detail/message elements', () => {
    const alert = createTestAlert();
    const msg = notificationService.buildMessage('feishu', alert, alert.instance_name, alert.instance_host);
    expect(msg.msg_type).toBe('interactive');
    expect(msg.card.header.title.tag).toBe('plain_text');
    expect(msg.card.elements[0]).toMatchObject({ tag: 'div', text: { tag: 'lark_md' } });
    for (const s of ['prod-mysql-01', '10.0.1.50', 'performance']) expect(msg.card.elements[0].text.content).toContain(s);
    expect(msg.card.elements[1]).toEqual({ tag: 'div', text: { tag: 'plain_text', content: alert.message } });

    for (const [level, template] of [['critical', 'red'], ['error', 'red'], ['warning', 'orange'], ['info', 'blue']] as const) {
      expect(notificationService.buildMessage('feishu', createTestAlert({ level })).card.header.template).toBe(template);
    }
  });

  it('formats generic webhook JSON payload with ISO timestamp and nullable metrics', () => {
    const alert = createTestAlert();
    const msg = notificationService.buildMessage('webhook', alert, 'prod-mysql-01', '10.0.1.50');
    expect(msg).toMatchObject({
      alert_id: 42, instance_name: 'prod-mysql-01', instance_host: '10.0.1.50', alert_type: 'performance', level: 'critical',
      title: 'CPU 使用率过高', message: 'CPU 使用率持续超过 95%，建议立即排查', metric_value: '96.8', threshold_value: '95',
      created_at: '2024-06-15T10:30:00.000Z',
    });
    expect(msg).toHaveProperty('url');
    const emptyMetric = notificationService.buildMessage('webhook', createTestAlert({ metric_name: null, metric_value: null, threshold_value: null }));
    expect(emptyMetric).toMatchObject({ metric_value: null, threshold_value: null });
  });

  it.each([
    ['dingtalk', (m: any) => m.markdown.text],
    ['wecom', (m: any) => m.markdown.content],
    ['feishu', (m: any) => m.card.elements[0].text.content],
  ] as const)('substitutes all template variables for %s without leftover placeholders', (channel, extract) => {
    const text = extract(notificationService.buildMessage(channel, createTestAlert(), 'my-instance', '10.0.0.1'));
    for (const p of PLACEHOLDERS) expect(text).not.toContain(p);
    if (channel === 'dingtalk') {
      for (const v of ['my-instance', '10.0.0.1', 'performance', 'cpu_usage', '96.8', '95', '2024-06-15']) expect(text).toContain(v);
    }
  });
});
