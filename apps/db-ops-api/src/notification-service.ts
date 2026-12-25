import { setTimeout as delay } from 'node:timers/promises';
import * as crypto from 'crypto';
import * as https from 'node:https';
import nodemailer from 'nodemailer';
import { ALERT_LEVELS } from './alert-levels.js';
import { notificationDatabaseService, type PendingAlert, type NotificationChannel } from './notification-database-service';
import { validateEmailChannelConfig } from './notification-channel-config.js';
import { decryptData } from './db-connection';
import { exchangeMicrosoftSmtpRefreshToken } from './smtp-oauth2.js';
import { signFeishuWebhookPayload } from './feishu-webhook.js';
import { createPinnedLookup, resolveOutboundTarget, OutboundPolicyError } from './security/outbound-policy.js';

export { createPinnedLookup } from './security/outbound-policy.js';

const FEISHU_ALERT_COLORS: Record<string, string> = { info: 'blue', warning: 'orange', error: 'red', critical: 'red' };

interface ChannelMessageSpec {
  title: string; feishuTemplate: string; dingtalkLines: string[]; wecomLines: string[]; feishuLines: string[];
  emailLines: string[]; markdownFooter: string; emailFooter: string;
  feishuExtraElements: Array<Record<string, unknown>>; webhookPayload: Record<string, unknown>;
}

function formatChannelPayload(channelType: string, spec: ChannelMessageSpec): any {
  switch (channelType) {
    case 'dingtalk':
      return { msgtype: 'markdown', markdown: { title: spec.title, text: `### ${spec.title}\n\n${spec.dingtalkLines.map(l => `- ${l}`).join('\n')}\n\n${spec.markdownFooter}` }, at: { isAtAll: false } };
    case 'wecom':
      return { msgtype: 'markdown', markdown: { content: `### ${spec.title}\n\n${spec.wecomLines.map(l => `> ${l}`).join('\n')}\n\n${spec.markdownFooter}` } };
    case 'feishu':
      return {
        msg_type: 'interactive',
        card: {
          header: { title: { tag: 'plain_text', content: spec.title }, template: spec.feishuTemplate },
          elements: [{ tag: 'div', text: { tag: 'lark_md', content: spec.feishuLines.join('\n') } }, ...spec.feishuExtraElements],
        },
      };
    case 'email': return { subject: spec.title, text: `${spec.emailLines.join('\n')}\n\n${spec.emailFooter}` };
    default: return spec.webhookPayload;
  }
}

export class NotificationService {
  async deliverAlertToChannel(alert: PendingAlert, channel: NotificationChannel, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!channel.enabled) return;
    const res = await this.send(channel, this.buildMessage(channel.type, alert, alert.instance_name, alert.instance_host), signal);
    if (!res.success) throw new Error(res.error || 'NOTIFICATION_DELIVERY_FAILED');
    signal?.throwIfAborted();
    const rec = await notificationDatabaseService.recordNotification({ alert_id: alert.id, channel_id: channel.id, status: 'sent', sent_at: new Date() });
    if (!rec.success) throw new Error(rec.error || 'NOTIFICATION_AUDIT_WRITE_FAILED');
  }

  routeAlert(alert: PendingAlert, channels: NotificationChannel[]): NotificationChannel[] {
    const alertIdx = ALERT_LEVELS.indexOf(alert.level);
    if (alertIdx < 0) throw new Error('NOTIFICATION_LEVEL_INVALID');
    return channels.filter(ch => {
      const chIdx = ALERT_LEVELS.indexOf(ch.config?.severity === undefined ? 'info' : ch.config.severity);
      if (chIdx < 0) throw new Error('NOTIFICATION_SEVERITY_INVALID');
      return chIdx <= alertIdx;
    });
  }

  buildMessage(channelType: string, alert: PendingAlert, instanceName?: string | null, instanceHost?: string | null): any {
    const inst = instanceName || '未知实例', host = instanceHost || 'N/A';
    const metric = `${alert.metric_name || 'N/A'} = ${alert.metric_value || 'N/A'}`, threshold = alert.threshold_value || 'N/A';
    const createdAt = alert.created_at instanceof Date ? alert.created_at.toISOString() : String(alert.created_at);
    const common = [`**实例**: ${inst} (${host})`, `**类型**: ${alert.alert_type}`, `**等级**: ${alert.level}`, `**指标**: ${metric}`, `**阈值**: ${threshold}`, `**时间**: ${createdAt}`];
    return formatChannelPayload(channelType, {
      title: `[${alert.level.toUpperCase()}] ${alert.title}`, feishuTemplate: FEISHU_ALERT_COLORS[alert.level] || 'blue',
      dingtalkLines: common, wecomLines: [`**实例**: ${inst}`, `**主机**: ${host}`, ...common.slice(1)], feishuLines: common,
      emailLines: [`告警等级: ${alert.level}`, `实例: ${inst} (${host})`, `类型: ${alert.alert_type}`, `指标: ${metric}`, `阈值: ${threshold}`, `时间: ${createdAt}`],
      markdownFooter: alert.message, emailFooter: alert.message,
      feishuExtraElements: [{ tag: 'div', text: { tag: 'plain_text', content: alert.message } }],
      webhookPayload: { alert_id: alert.id, instance_name: inst, instance_host: host, alert_type: alert.alert_type, level: alert.level, title: alert.title, message: alert.message, metric_value: alert.metric_value, threshold_value: alert.threshold_value, created_at: createdAt, url: `${host}:${alert.id}` },
    });
  }

  private buildSignedUrl(webhookUrl: string, secret?: string): string {
    if (!secret) return webhookUrl;
    const ts = Date.now();
    const sign = crypto.createHmac('sha256', secret).update(`${ts}\n${secret}`).digest('base64');
    return `${webhookUrl}${webhookUrl.includes('?') ? '&' : '?'}timestamp=${ts}&sign=${encodeURIComponent(sign)}`;
  }

  async send(channel: NotificationChannel, message: any, signal?: AbortSignal, businessKey?: string, retryDeadline?: number, onTransportStart?: () => void): Promise<{ success: boolean; error?: string }> {
    signal?.throwIfAborted();
    if (channel.type === 'email') {
      if (!validateEmailChannelConfig(channel.config).valid) return { success: false, error: 'EMAIL_CONFIGURATION_INVALID' };
      try {
        const email = message?.type === 'scheduled_report' ? { subject: `报表已生成 #${message.report.id}`, text: `报表 #${message.report.id} ${message.report.name}\n下载路径 ${message.downloadPath}` } : message;
        if (onTransportStart) await this.sendEmail(channel.config, email, channel.id, signal, businessKey, onTransportStart);
        else if (businessKey) await this.sendEmail(channel.config, email, channel.id, signal, businessKey);
        else await this.sendEmail(channel.config, email, channel.id, ...(signal ? [signal] : []));
        signal?.throwIfAborted();
        return { success: true };
      } catch { signal?.throwIfAborted(); return { success: false, error: 'EMAIL_DELIVERY_FAILED' }; }
    }

    try {
      const webhookUrl = channel.config?.webhook_url_encrypted ? decryptData(channel.config.webhook_url_encrypted) : channel.config?.webhook_url;
      if (!webhookUrl) return { success: false, error: '渠道未配置 webhook_url' };
      const target = await resolveOutboundTarget(webhookUrl);
      signal?.throwIfAborted();
      const secret = this.getWebhookSecret(channel.config);
      const url = channel.type === 'dingtalk' ? this.buildSignedUrl(webhookUrl, secret) : webhookUrl;
      const payload = channel.type === 'feishu' && secret ? signFeishuWebhookPayload(message, secret) : message;
      if (retryDeadline !== undefined && Date.now() >= retryDeadline) throw new Error('DELIVERY_RETENTION_EXPIRED');
      const stableKey = channel.type === 'webhook' && channel.config.idempotency_contract === 'receiver-deduplicates' ? businessKey : undefined;
      const response = onTransportStart
        ? await this.postJsonToVerifiedTarget(url, target.addresses, payload, signal, stableKey, onTransportStart)
        : stableKey ? await this.postJsonToVerifiedTarget(url, target.addresses, payload, signal, stableKey)
          : await this.postJsonToVerifiedTarget(url, target.addresses, payload, ...(signal ? [signal] : []));
      signal?.throwIfAborted();
      if (response.statusCode >= 300 && response.statusCode < 400) return { success: false, error: 'OUTBOUND_REDIRECT_DENIED' };
      if (response.statusCode < 200 || response.statusCode >= 300) return { success: false, error: `OUTBOUND_HTTP_${response.statusCode}` };
      let parsed: any = {};
      try { parsed = response.body ? JSON.parse(response.body) : {}; } catch { parsed = {}; }
      if ((parsed.errcode !== undefined && parsed.errcode !== 0) || (parsed.code !== undefined && parsed.code !== 0)) return { success: false, error: 'OUTBOUND_PLATFORM_REJECTED' };
      return { success: true };
    } catch (error: any) {
      signal?.throwIfAborted();
      return error instanceof OutboundPolicyError ? { success: false, error: error.reasonCode } : { success: false, error: 'OUTBOUND_REQUEST_FAILED' };
    }
  }

  private async sendEmail(config: NotificationChannel['config'], message: { subject?: string; text?: string }, channelId?: number, signal?: AbortSignal, businessKey?: string, onTransportStart?: () => void): Promise<void> {
    signal?.throwIfAborted();
    const port = Number(config.smtp_port);
    let auth: { user: string; pass: string } | { type: 'OAuth2'; user: string; accessToken: string };
    if (config.smtp_auth === 'oauth2') {
      const cred = { ...config };
      const oauth = await exchangeMicrosoftSmtpRefreshToken({ tenant: cred.oauth2_tenant!, clientId: cred.oauth2_client_id!, refreshToken: decryptData(cred.oauth2_refresh_token_encrypted!), signal });
      if (oauth.refreshToken && channelId !== undefined) {
        const persisted = await notificationDatabaseService.updateOAuth2RefreshToken(channelId, oauth.refreshToken, cred);
        if (!persisted.success) throw new Error('OAUTH_REFRESH_TOKEN_PERSIST_FAILED');
      }
      if (oauth.interruption) throw oauth.interruption.reason;
      auth = { type: 'OAuth2', user: config.smtp_username!, accessToken: oauth.accessToken };
    } else auth = { user: config.smtp_username!, pass: config.password || decryptData(config.password_encrypted!) };

    signal?.throwIfAborted();
    const transport = nodemailer.createTransport({
      host: config.smtp_host!, port, secure: config.smtp_secure === true || port === 465,
      requireTLS: config.smtp_require_tls ?? port !== 465, auth, tls: { minVersion: 'TLSv1.2' },
      connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 10_000,
    });
    try {
      signal?.throwIfAborted();
      const mail = {
        ...(businessKey ? { messageId: `<${crypto.createHash('sha256').update(businessKey).digest('hex')}@slide.local>` } : {}),
        from: config.from!, to: config.to!, subject: message.subject || '数据库运维助手通知', text: message.text || '',
      };
      signal?.throwIfAborted();
      onTransportStart?.();
      await transport.sendMail(mail);
    } finally { transport.close(); }
  }

  private getWebhookSecret(config: NotificationChannel['config']): string | undefined {
    if (typeof config.secret_encrypted === 'string' && config.secret_encrypted.length > 0) return decryptData(config.secret_encrypted);
    return typeof config.secret === 'string' && config.secret.length > 0 ? config.secret : undefined;
  }

  private postJsonToVerifiedTarget(urlText: string, addresses: string[], message: unknown, signal?: AbortSignal, businessKey?: string, onTransportStart?: () => void): Promise<{ statusCode: number; body: string }> {
    signal?.throwIfAborted();
    const url = new URL(urlText), payload = JSON.stringify(message);
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      onTransportStart?.();
      const req = https.request({
        signal, protocol: 'https:', hostname: url.hostname, port: 443, path: `${url.pathname}${url.search}`, method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...(businessKey ? { 'Idempotency-Key': businessKey } : {}) },
        servername: url.hostname, rejectUnauthorized: true, lookup: createPinnedLookup(addresses[0]),
      }, res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', c => { body += c; });
        res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body }));
      });
      req.setTimeout(10_000, () => req.destroy(new Error('OUTBOUND_TIMEOUT')));
      req.once('error', reject);
      req.end(payload);
    });
  }

  async sendWithRetry(channel: NotificationChannel, message: any, startAttempt = 1, signal?: AbortSignal): Promise<{ success: boolean; error?: string }> {
    const maxAttempts = 3;
    for (let attempt = startAttempt; ; attempt++) {
      signal?.throwIfAborted();
      let transportStarted = false, lastError: string | undefined;
      try {
        const res = channel.type === 'email'
          ? await this.send(channel, message, signal, undefined, undefined, () => { transportStarted = true; })
          : await this.send(channel, message, ...(signal ? [signal] : []));
        signal?.throwIfAborted();
        if (res.success) return res;
        lastError = res.error;
      } catch (err: any) { signal?.throwIfAborted(); lastError = err.message; }
      if (transportStarted) return { success: false, error: 'DELIVERY_OUTCOME_UNCERTAIN' };
      if (attempt >= maxAttempts) return { success: false, error: `重试 ${maxAttempts} 次后仍失败: ${lastError}` };
      const delayMs = 5000 * Math.pow(3, attempt - 1);
      console.log(`⏳ 发送失败，${delayMs / 1000}s 后重试（第 ${attempt + 1} 次）: ${channel.name}`);
      await delay(delayMs, undefined, { signal });
    }
  }

  buildApprovalMessage(channelType: string, d: { action: 'approve' | 'reject'; notes?: string; sqlSummary: string; instanceName: string; submitTime: string; reviewerName: string; riskLevel: string }): any {
    const actionLabel = d.action === 'approve' ? '已通过' : '已驳回', summary = d.sqlSummary.substring(0, 100);
    const md = [`**结果**: ${actionLabel}`, `**审批人**: ${d.reviewerName}`, `**实例**: ${d.instanceName}`, `**风险等级**: ${d.riskLevel}`, `**提交时间**: ${d.submitTime}`, ...(d.notes ? [`**备注**: ${d.notes}`] : [])];
    return formatChannelPayload(channelType, {
      title: `[审批${d.action === 'approve' ? '通过' : '驳回'}] ${d.instanceName}`, feishuTemplate: d.action === 'approve' ? 'green' : 'red',
      dingtalkLines: md, wecomLines: md,
      feishuLines: [`**实例**: ${d.instanceName}`, `**结果**: ${actionLabel}`, `**审批人**: ${d.reviewerName}`, `**风险等级**: ${d.riskLevel}`, `**提交时间**: ${d.submitTime}`, ...(d.notes ? [`**备注**: ${d.notes}`] : [])],
      emailLines: [`结果: ${actionLabel}`, `审批人: ${d.reviewerName}`, `实例: ${d.instanceName}`, `风险等级: ${d.riskLevel}`, `提交时间: ${d.submitTime}`, ...(d.notes ? [`备注: ${d.notes}`] : [])],
      markdownFooter: `\`\`\`sql\n${summary}\n\`\`\``, emailFooter: `SQL 摘要:\n${summary}`,
      feishuExtraElements: [{ tag: 'hr' }, { tag: 'note', elements: [{ tag: 'plain_text', content: summary }] }],
      webhookPayload: { type: 'approval', action: d.action, instance_name: d.instanceName, result: actionLabel, reviewer: d.reviewerName, risk_level: d.riskLevel, submit_time: d.submitTime, notes: d.notes || null, sql_summary: summary },
    });
  }
}

export const notificationService = new NotificationService();
