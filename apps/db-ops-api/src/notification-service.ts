/**
 * 通知外发服务
 * 负责定时报表、SQL 审批与通道测试通知的消息构建与外发传输（监控告警由 HertzBeat 投递）
 */
import { setTimeout as delay } from 'node:timers/promises';
import * as crypto from 'crypto';
import * as https from 'node:https';
import nodemailer from 'nodemailer';
import { ALERT_LEVELS } from './alert-levels.js';
import { notificationDatabaseService } from './notification-database-service';
import type { PendingAlert, NotificationChannel } from './notification-database-service';
import { validateEmailChannelConfig } from './notification-channel-config.js';
import { decryptData } from './db-connection';
import { exchangeMicrosoftSmtpRefreshToken } from './smtp-oauth2.js';
import { signFeishuWebhookPayload } from './feishu-webhook.js';
import { createPinnedLookup, resolveOutboundTarget, OutboundPolicyError } from './security/outbound-policy.js';

export { createPinnedLookup } from './security/outbound-policy.js';

const FEISHU_ALERT_COLORS: Record<string, string> = {
  info: 'blue',
  warning: 'orange',
  error: 'red',
  critical: 'red',
};

interface ChannelMessageSpec {
  title: string;
  feishuTemplate: string;
  dingtalkLines: string[];
  wecomLines: string[];
  feishuLines: string[];
  emailLines: string[];
  markdownFooter: string;
  emailFooter: string;
  feishuExtraElements: Array<Record<string, unknown>>;
  webhookPayload: Record<string, unknown>;
}

function formatChannelPayload(channelType: string, spec: ChannelMessageSpec): any {
  switch (channelType) {
    case 'dingtalk':
      return {
        msgtype: 'markdown',
        markdown: {
          title: spec.title,
          text: `### ${spec.title}\n\n${spec.dingtalkLines.map((l) => `- ${l}`).join('\n')}\n\n${spec.markdownFooter}`,
        },
        at: { isAtAll: false },
      };
    case 'wecom':
      return {
        msgtype: 'markdown',
        markdown: {
          content: `### ${spec.title}\n\n${spec.wecomLines.map((l) => `> ${l}`).join('\n')}\n\n${spec.markdownFooter}`,
        },
      };
    case 'feishu':
      return {
        msg_type: 'interactive',
        card: {
          header: { title: { tag: 'plain_text', content: spec.title }, template: spec.feishuTemplate },
          elements: [
            { tag: 'div', text: { tag: 'lark_md', content: spec.feishuLines.join('\n') } },
            ...spec.feishuExtraElements,
          ],
        },
      };
    case 'email':
      return {
        subject: spec.title,
        text: `${spec.emailLines.join('\n')}\n\n${spec.emailFooter}`,
      };
    case 'webhook':
    default:
      return spec.webhookPayload;
  }
}

export class NotificationService {
  /** Sends one durable workflow delivery attempt. Failures propagate to WorkerRuntime. */
  async deliverAlertToChannel(alert: PendingAlert, channel: NotificationChannel, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!channel.enabled) return;
    const message = this.buildMessage(channel.type, alert, alert.instance_name, alert.instance_host);
    const result = await this.send(channel, message, signal);
    if (!result.success) throw new Error(result.error || 'NOTIFICATION_DELIVERY_FAILED');
    signal?.throwIfAborted();
    const recorded = await notificationDatabaseService.recordNotification({
      alert_id: alert.id,
      channel_id: channel.id,
      status: 'sent',
      sent_at: new Date(),
    });
    if (!recorded.success) throw new Error(recorded.error || 'NOTIFICATION_AUDIT_WRITE_FAILED');
  }

  /** 路由告警到匹配渠道：渠道 severity 级别覆盖不低于该级别的告警。 */
  routeAlert(alert: PendingAlert, channels: NotificationChannel[]): NotificationChannel[] {
    const alertLevelIndex = ALERT_LEVELS.indexOf(alert.level);
    if (alertLevelIndex < 0) throw new Error('NOTIFICATION_LEVEL_INVALID');
    return channels.filter((ch) => {
      const channelSeverity = ch.config?.severity === undefined ? 'info' : ch.config.severity;
      const channelLevelIndex = ALERT_LEVELS.indexOf(channelSeverity);
      if (channelLevelIndex < 0) throw new Error('NOTIFICATION_SEVERITY_INVALID');
      return channelLevelIndex <= alertLevelIndex;
    });
  }

  buildMessage(
    channelType: string,
    alert: PendingAlert,
    instanceName?: string | null,
    instanceHost?: string | null,
  ): any {
    const inst = instanceName || '未知实例';
    const host = instanceHost || 'N/A';
    const metric = `${alert.metric_name || 'N/A'} = ${alert.metric_value || 'N/A'}`;
    const threshold = alert.threshold_value || 'N/A';
    const createdAt = alert.created_at instanceof Date ? alert.created_at.toISOString() : String(alert.created_at);
    const commonLines = [
      `**实例**: ${inst} (${host})`,
      `**类型**: ${alert.alert_type}`,
      `**等级**: ${alert.level}`,
      `**指标**: ${metric}`,
      `**阈值**: ${threshold}`,
      `**时间**: ${createdAt}`,
    ];
    return formatChannelPayload(channelType, {
      title: `[${alert.level.toUpperCase()}] ${alert.title}`,
      feishuTemplate: FEISHU_ALERT_COLORS[alert.level] || 'blue',
      dingtalkLines: commonLines,
      wecomLines: [
        `**实例**: ${inst}`,
        `**主机**: ${host}`,
        ...commonLines.slice(1),
      ],
      feishuLines: commonLines,
      emailLines: [
        `告警等级: ${alert.level}`,
        `实例: ${inst} (${host})`,
        `类型: ${alert.alert_type}`,
        `指标: ${metric}`,
        `阈值: ${threshold}`,
        `时间: ${createdAt}`,
      ],
      markdownFooter: alert.message,
      emailFooter: alert.message,
      feishuExtraElements: [{ tag: 'div', text: { tag: 'plain_text', content: alert.message } }],
      webhookPayload: {
        alert_id: alert.id,
        instance_name: inst,
        instance_host: host,
        alert_type: alert.alert_type,
        level: alert.level,
        title: alert.title,
        message: alert.message,
        metric_value: alert.metric_value,
        threshold_value: alert.threshold_value,
        created_at: createdAt,
        url: `${host}:${alert.id}`,
      },
    });
  }

  private buildSignedUrl(webhookUrl: string, secret?: string): string {
    if (!secret) return webhookUrl;
    const timestamp = Date.now();
    const sign = crypto.createHmac('sha256', secret).update(`${timestamp}\n${secret}`).digest('base64');
    const separator = webhookUrl.includes('?') ? '&' : '?';
    return `${webhookUrl}${separator}timestamp=${timestamp}&sign=${encodeURIComponent(sign)}`;
  }

  async send(
    channel: NotificationChannel,
    message: any,
    signal?: AbortSignal,
    businessKey?: string,
    retryDeadline?: number,
    onTransportStart?: () => void,
  ): Promise<{ success: boolean; error?: string }> {
    signal?.throwIfAborted();
    if (channel.type === 'email') {
      if (!this.isValidEmailConfiguration(channel.config)) {
        return { success: false, error: 'EMAIL_CONFIGURATION_INVALID' };
      }
      try {
        const email = message?.type === 'scheduled_report'
          ? { subject: `报表已生成 #${message.report.id}`, text: `报表 #${message.report.id} ${message.report.name}\n下载路径 ${message.downloadPath}` }
          : message;
        if (onTransportStart) await this.sendEmail(channel.config, email, channel.id, signal, businessKey, onTransportStart);
        else if (businessKey) await this.sendEmail(channel.config, email, channel.id, signal, businessKey);
        else await this.sendEmail(channel.config, email, channel.id, ...(signal ? [signal] : []));
        signal?.throwIfAborted();
        return { success: true };
      } catch {
        signal?.throwIfAborted();
        return { success: false, error: 'EMAIL_DELIVERY_FAILED' };
      }
    }

    try {
      // An encrypted value is authoritative: never fall back after a bad envelope.
      const webhookUrl = channel.config?.webhook_url_encrypted
        ? decryptData(channel.config.webhook_url_encrypted)
        : channel.config?.webhook_url;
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
        : stableKey
          ? await this.postJsonToVerifiedTarget(url, target.addresses, payload, signal, stableKey)
          : await this.postJsonToVerifiedTarget(url, target.addresses, payload, ...(signal ? [signal] : []));

      signal?.throwIfAborted();
      if (response.statusCode >= 300 && response.statusCode < 400) return { success: false, error: 'OUTBOUND_REDIRECT_DENIED' };
      if (response.statusCode < 200 || response.statusCode >= 300) return { success: false, error: `OUTBOUND_HTTP_${response.statusCode}` };

      let result: any = {};
      try { result = response.body ? JSON.parse(response.body) : {}; } catch { result = {}; }
      if ((result.errcode !== undefined && result.errcode !== 0) || (result.code !== undefined && result.code !== 0)) {
        return { success: false, error: 'OUTBOUND_PLATFORM_REJECTED' };
      }
      return { success: true };
    } catch (error: any) {
      signal?.throwIfAborted();
      if (error instanceof OutboundPolicyError) return { success: false, error: error.reasonCode };
      return { success: false, error: 'OUTBOUND_REQUEST_FAILED' };
    }
  }

  private isValidEmailConfiguration(config: NotificationChannel['config']): boolean {
    return validateEmailChannelConfig(config).valid;
  }

  private async sendEmail(
    config: NotificationChannel['config'],
    message: { subject?: string; text?: string },
    channelId?: number,
    signal?: AbortSignal,
    businessKey?: string,
    onTransportStart?: () => void,
  ): Promise<void> {
    signal?.throwIfAborted();
    const port = Number(config.smtp_port);
    let auth: { user: string; pass: string } | { type: 'OAuth2'; user: string; accessToken: string };
    if (config.smtp_auth === 'oauth2') {
      const credential = { ...config };
      const oauth = await exchangeMicrosoftSmtpRefreshToken({
        tenant: credential.oauth2_tenant!,
        clientId: credential.oauth2_client_id!,
        refreshToken: decryptData(credential.oauth2_refresh_token_encrypted!),
        signal,
      });
      if (oauth.refreshToken && channelId !== undefined) {
        const persisted = await notificationDatabaseService.updateOAuth2RefreshToken(channelId, oauth.refreshToken, credential);
        if (!persisted.success) throw new Error('OAUTH_REFRESH_TOKEN_PERSIST_FAILED');
      }
      if (oauth.interruption) throw oauth.interruption.reason;
      auth = { type: 'OAuth2', user: config.smtp_username!, accessToken: oauth.accessToken };
    } else {
      auth = { user: config.smtp_username!, pass: config.password || decryptData(config.password_encrypted!) };
    }
    signal?.throwIfAborted();
    const transport = nodemailer.createTransport({
      host: config.smtp_host!,
      port,
      secure: config.smtp_secure === true || port === 465,
      requireTLS: config.smtp_require_tls ?? port !== 465,
      auth,
      tls: { minVersion: 'TLSv1.2' },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 10_000,
    });
    try {
      signal?.throwIfAborted();
      const mail = {
        ...(businessKey ? { messageId: `<${crypto.createHash('sha256').update(businessKey).digest('hex')}@slide.local>` } : {}),
        from: config.from!,
        to: config.to!,
        subject: message.subject || '数据库运维助手通知',
        text: message.text || '',
      };
      signal?.throwIfAborted();
      onTransportStart?.();
      await transport.sendMail(mail);
    } finally {
      transport.close();
    }
  }

  private getWebhookSecret(config: NotificationChannel['config']): string | undefined {
    if (typeof config.secret_encrypted === 'string' && config.secret_encrypted.length > 0) {
      return decryptData(config.secret_encrypted);
    }
    return typeof config.secret === 'string' && config.secret.length > 0 ? config.secret : undefined;
  }

  /** Pin requests to validated DNS results while retaining TLS hostname verification. */
  private postJsonToVerifiedTarget(
    urlText: string,
    addresses: string[],
    message: unknown,
    signal?: AbortSignal,
    businessKey?: string,
    onTransportStart?: () => void,
  ): Promise<{ statusCode: number; body: string }> {
    signal?.throwIfAborted();
    const url = new URL(urlText);
    const payload = JSON.stringify(message);
    return new Promise((resolve, reject) => {
      const options = {
        signal,
        protocol: 'https:',
        hostname: url.hostname,
        port: 443,
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          ...(businessKey ? { 'Idempotency-Key': businessKey } : {}),
        },
        servername: url.hostname,
        rejectUnauthorized: true,
        lookup: createPinnedLookup(addresses[0]),
      };
      signal?.throwIfAborted();
      onTransportStart?.();
      const request = https.request(options, (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => { body += chunk; });
        response.on('end', () => resolve({ statusCode: response.statusCode ?? 0, body }));
      });
      request.setTimeout(10_000, () => request.destroy(new Error('OUTBOUND_TIMEOUT')));
      request.once('error', reject);
      request.end(payload);
    });
  }

  /**
   * 带重试的发送，最多 3 次，指数退避 (5s, 15s, 45s)；SMTP 开始后的未知结果停止重试。
   */
  async sendWithRetry(
    channel: NotificationChannel,
    message: any,
    startAttempt: number = 1,
    signal?: AbortSignal,
  ): Promise<{ success: boolean; error?: string }> {
    const maxAttempts = 3;
    for (let attempt = startAttempt; ; attempt++) {
      signal?.throwIfAborted();
      let transportStarted = false;
      let lastError: string | undefined;
      try {
        // F2: approval callers lack a durable delivery gate; once SMTP starts, fail closed.
        const result = channel.type === 'email'
          ? await this.send(channel, message, signal, undefined, undefined, () => { transportStarted = true; })
          : await this.send(channel, message, ...(signal ? [signal] : []));
        signal?.throwIfAborted();
        if (result.success) return result;
        lastError = result.error;
      } catch (error: any) {
        signal?.throwIfAborted();
        lastError = error.message;
      }
      if (transportStarted) return { success: false, error: 'DELIVERY_OUTCOME_UNCERTAIN' };
      if (attempt >= maxAttempts) {
        return { success: false, error: `重试 ${maxAttempts} 次后仍失败: ${lastError}` };
      }
      const delayMs = 5000 * Math.pow(3, attempt - 1);
      console.log(`⏳ 发送失败，${delayMs / 1000}s 后重试（第 ${attempt + 1} 次）: ${channel.name}`);
      await delay(delayMs, undefined, { signal });
    }
  }

  buildApprovalMessage(
    channelType: string,
    approvalData: {
      action: 'approve' | 'reject';
      notes?: string;
      sqlSummary: string;
      instanceName: string;
      submitTime: string;
      reviewerName: string;
      riskLevel: string;
    },
  ): any {
    const actionLabel = approvalData.action === 'approve' ? '已通过' : '已驳回';
    const title = `[审批${approvalData.action === 'approve' ? '通过' : '驳回'}] ${approvalData.instanceName}`;
    const summary = approvalData.sqlSummary.substring(0, 100);
    const mdLines = [
      `**结果**: ${actionLabel}`,
      `**审批人**: ${approvalData.reviewerName}`,
      `**实例**: ${approvalData.instanceName}`,
      `**风险等级**: ${approvalData.riskLevel}`,
      `**提交时间**: ${approvalData.submitTime}`,
      ...(approvalData.notes ? [`**备注**: ${approvalData.notes}`] : []),
    ];
    return formatChannelPayload(channelType, {
      title,
      feishuTemplate: approvalData.action === 'approve' ? 'green' : 'red',
      dingtalkLines: mdLines,
      wecomLines: mdLines,
      feishuLines: [
        `**实例**: ${approvalData.instanceName}`,
        `**结果**: ${actionLabel}`,
        `**审批人**: ${approvalData.reviewerName}`,
        `**风险等级**: ${approvalData.riskLevel}`,
        `**提交时间**: ${approvalData.submitTime}`,
        ...(approvalData.notes ? [`**备注**: ${approvalData.notes}`] : []),
      ],
      emailLines: [
        `结果: ${actionLabel}`,
        `审批人: ${approvalData.reviewerName}`,
        `实例: ${approvalData.instanceName}`,
        `风险等级: ${approvalData.riskLevel}`,
        `提交时间: ${approvalData.submitTime}`,
        ...(approvalData.notes ? [`备注: ${approvalData.notes}`] : []),
      ],
      markdownFooter: `\`\`\`sql\n${summary}\n\`\`\``,
      emailFooter: `SQL 摘要:\n${summary}`,
      feishuExtraElements: [
        { tag: 'hr' },
        { tag: 'note', elements: [{ tag: 'plain_text', content: summary }] },
      ],
      webhookPayload: {
        type: 'approval',
        action: approvalData.action,
        instance_name: approvalData.instanceName,
        result: actionLabel,
        reviewer: approvalData.reviewerName,
        risk_level: approvalData.riskLevel,
        submit_time: approvalData.submitTime,
        notes: approvalData.notes || null,
        sql_summary: summary,
      },
    });
  }
}

export const notificationService = new NotificationService();
