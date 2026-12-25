import { ALERT_LEVELS } from './alert-levels.js';

export const NOTIFICATION_CHANNEL_TYPES = ['email', 'dingtalk', 'wecom', 'feishu', 'webhook'] as const;
export type NotificationChannelType = (typeof NOTIFICATION_CHANNEL_TYPES)[number];
export type NotificationConfigErrorCode = 'NOTIFICATION_CHANNEL_TYPE_INVALID' | 'NOTIFICATION_CHANNEL_CONFIG_INVALID' | 'EMAIL_CONFIGURATION_INVALID';
export interface NotificationConfigValidationOptions { partial?: boolean; allowEncryptedCredentials?: boolean; }
export type NotificationConfigValidation = { valid: true; config: Record<string, unknown> } | { valid: false; code: NotificationConfigErrorCode; field?: string; message: string };

const EMAIL_PATTERN = /^[^@\s<>]+@[^@\s<>]+$/;
const EMAIL_AUTH_MODES = new Set(['password', 'oauth2']);
const EMAIL_FIELDS = ['severity', 'smtp_host', 'smtp_port', 'smtp_username', 'smtp_auth', 'password', 'password_encrypted', 'oauth2_tenant', 'oauth2_client_id', 'oauth2_refresh_token', 'oauth2_refresh_token_encrypted', 'from', 'to', 'smtp_secure', 'smtp_require_tls'];

export function applicableNotificationConfig(type: string, config: Record<string, unknown>): Record<string, unknown> {
  const fields = type === 'email' ? EMAIL_FIELDS : ['severity', 'webhook_url', 'webhook_url_encrypted', 'secret', 'secret_encrypted', ...(type === 'webhook' ? ['idempotency_contract', 'idempotency_retention_seconds'] : [])];
  return Object.fromEntries(fields.filter(f => Object.hasOwn(config, f)).map(f => [f, config[f]]));
}

export const isNotificationChannelType = (v: unknown): v is NotificationChannelType => typeof v === 'string' && NOTIFICATION_CHANNEL_TYPES.includes(v as NotificationChannelType);
const invalid = (field: string | undefined, message: string, code: NotificationConfigErrorCode = 'EMAIL_CONFIGURATION_INVALID'): NotificationConfigValidation => ({ valid: false, code, field, message });
const asRecord = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const hasOwn = (r: Record<string, unknown>, k: string): boolean => Object.prototype.hasOwnProperty.call(r, k);

function nonEmptyString(value: unknown, field: string, maxLen: number): NotificationConfigValidation | null {
  if (typeof value !== 'string' || !value.trim()) return invalid(field, `${field} 必须为非空字符串`);
  if (value.length > maxLen) return invalid(field, `${field} 长度不能超过 ${maxLen} 个字符`);
  return /[\u0000-\u001f\u007f]/.test(value) ? invalid(field, `${field} 不能包含控制字符`) : null;
}

function normalizeAddressList(value: unknown, field: string): { value?: string; error?: NotificationConfigValidation } {
  const values = Array.isArray(value) ? value : [value];
  if (!values.length) return { error: invalid(field, `${field} 至少需要一个邮箱地址`) };
  const addresses: string[] = [];
  for (const item of values) {
    if (typeof item !== 'string') return { error: invalid(field, `${field} 必须为邮箱地址字符串`) };
    for (const cand of item.split(/[;,]/).map(p => p.trim()).filter(Boolean)) {
      const addr = cand.match(/^([^<>]*)<([^<>]+)>$/)?.[2]?.trim() ?? cand;
      if (!EMAIL_PATTERN.test(addr)) return { error: invalid(field, `${field} 包含无效邮箱地址`) };
      addresses.push(cand);
    }
  }
  return addresses.length ? { value: addresses.join(', ') } : { error: invalid(field, `${field} 至少需要一个邮箱地址`) };
}

function validateCredentialPair(input: Record<string, unknown>, plainField: string, encField: string, modeLabel: string, partial: boolean): NotificationConfigValidation | null {
  const hasPlain = typeof input[plainField] === 'string' && (input[plainField] as string).length > 0;
  const hasEnc = typeof input[encField] === 'string' && (input[encField] as string).length > 0;
  if (!partial && !hasPlain && !hasEnc) return invalid(plainField, `${plainField} 是 ${modeLabel} 认证模式的必填凭据`);
  if (hasOwn(input, plainField) && !hasPlain) return invalid(plainField, `${plainField} 必须为非空字符串`);
  if (hasOwn(input, encField) && !hasEnc) return invalid(plainField, `${encField} 无效`);
  return null;
}

function validateEmailConfig(rawConfig: unknown, options: NotificationConfigValidationOptions = {}): NotificationConfigValidation {
  const raw = asRecord(rawConfig), input = raw ? { ...raw } : null, cleared: Record<string, unknown> = {};
  if (input && options.partial) {
    for (const f of ['password', 'oauth2_refresh_token']) if (input[f] === '' || input[f] === null) { cleared[f] = input[f]; delete input[f]; }
  }
  if (!input) return invalid(undefined, 'email 渠道 config 必须是对象', 'NOTIFICATION_CHANNEL_CONFIG_INVALID');
  const partial = options.partial === true, allowEnc = options.allowEncryptedCredentials !== false, config: Record<string, unknown> = { ...input };

  for (const [field, maxLen] of [['smtp_host', 253], ['smtp_username', 320]] as const) {
    if (!hasOwn(input, field)) { if (!partial) return invalid(field, `缺少必填字段：${field}`); continue; }
    const err = nonEmptyString(input[field], field, maxLen);
    if (err) return err;
    const val = String(input[field]).trim();
    if (field === 'smtp_host' && (val.includes('://') || /[\\/\s]/.test(val))) return invalid(field, 'smtp_host 必须是主机名或 IP 地址，不能包含 URL 或空白字符');
    config[field] = val;
  }

  if (hasOwn(input, 'smtp_port') || !partial) {
    if (!hasOwn(input, 'smtp_port')) return invalid('smtp_port', '缺少必填字段：smtp_port');
    const port = typeof input.smtp_port === 'number' || typeof input.smtp_port === 'string' ? Number(input.smtp_port) : Number.NaN;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return invalid('smtp_port', 'smtp_port 必须是 1-65535 范围内的整数');
    config.smtp_port = port;
  }
  for (const bField of ['smtp_secure', 'smtp_require_tls'] as const) {
    if (hasOwn(input, bField)) {
      if (typeof input[bField] !== 'boolean') return invalid(bField, `${bField} 必须是布尔值`);
      config[bField] = input[bField];
    }
  }

  const auth = hasOwn(input, 'smtp_auth') ? input.smtp_auth : partial ? undefined : 'password';
  if (auth !== undefined) {
    if (typeof auth !== 'string' || !EMAIL_AUTH_MODES.has(auth)) return invalid('smtp_auth', 'smtp_auth 只能是 password 或 oauth2');
    config.smtp_auth = auth;
  }
  if (!allowEnc) {
    const encField = ['password_encrypted', 'oauth2_refresh_token_encrypted'].find(f => hasOwn(input, f));
    if (encField) return invalid(encField === 'password_encrypted' ? 'password' : 'oauth2_refresh_token', '加密凭据由服务端管理，不能由客户端提交');
  }

  if (auth === undefined) {
    for (const [f, maxLen] of [['oauth2_tenant', 256], ['oauth2_client_id', 512]] as const) {
      if (!hasOwn(input, f)) continue;
      const err = nonEmptyString(input[f], f, maxLen);
      if (err) return err;
      config[f] = String(input[f]).trim();
    }
    for (const [f, label] of [['password', 'password'], ['password_encrypted', 'password'], ['oauth2_refresh_token', 'oauth2_refresh_token'], ['oauth2_refresh_token_encrypted', 'oauth2_refresh_token']] as const) {
      if (hasOwn(input, f) && (typeof input[f] !== 'string' || !(input[f] as string).length)) return invalid(label, `${f} 必须为非空字符串`);
    }
  } else if (auth === 'password') {
    const err = validateCredentialPair(input, 'password', 'password_encrypted', 'password', partial);
    if (err) return err;
  } else {
    for (const [f, maxLen] of [['oauth2_tenant', 256], ['oauth2_client_id', 512]] as const) {
      if (!hasOwn(input, f)) { if (!partial) return invalid(f, `缺少 OAuth2 必填字段：${f}`); continue; }
      const err = nonEmptyString(input[f], f, maxLen);
      if (err) return err;
      config[f] = String(input[f]).trim();
    }
    const err = validateCredentialPair(input, 'oauth2_refresh_token', 'oauth2_refresh_token_encrypted', 'OAuth2', partial);
    if (err) return err;
  }

  for (const field of ['from', 'to'] as const) {
    if (!hasOwn(input, field)) { if (!partial) return invalid(field, `缺少必填字段：${field}`); continue; }
    const addr = normalizeAddressList(input[field], field);
    if (addr.error) return addr.error;
    if ((addr.value?.length ?? 0) > 4096) return invalid(field, `${field} 长度不能超过 4096 个字符`);
    config[field] = addr.value;
  }
  return { valid: true, config: { ...config, ...cleared } };
}

export const validateEmailChannelConfig = (config: unknown, options: NotificationConfigValidationOptions = {}): NotificationConfigValidation => validateEmailConfig(config, options);

export function validateNotificationChannelConfig(type: unknown, config: unknown, options: NotificationConfigValidationOptions = {}): NotificationConfigValidation {
  if (!isNotificationChannelType(type)) return invalid(undefined, '不支持的通知渠道类型', 'NOTIFICATION_CHANNEL_TYPE_INVALID');
  const raw = asRecord(config);
  if (raw && options.allowEncryptedCredentials === false) {
    const enc = Object.keys(raw).find(k => /encrypted/i.test(k));
    if (enc) return invalid(enc.replace(/_encrypted$/, ''), '加密凭据由服务端管理，不能由客户端提交', 'NOTIFICATION_CHANNEL_CONFIG_INVALID');
  }
  if (raw) config = applicableNotificationConfig(type, raw);
  if (raw && hasOwn(raw, 'severity') && !ALERT_LEVELS.includes(raw.severity as string)) {
    return invalid('severity', 'severity 必须为 info、warning、error、critical 或 p0', 'NOTIFICATION_CHANNEL_CONFIG_INVALID');
  }
  if (raw && (raw.idempotency_contract !== undefined || raw.idempotency_retention_seconds !== undefined)) {
    if (type !== 'webhook' || raw.idempotency_contract !== 'receiver-deduplicates' || !Number.isSafeInteger(raw.idempotency_retention_seconds) || Number(raw.idempotency_retention_seconds) < 1 || Number(raw.idempotency_retention_seconds) > 604800) {
      return invalid('idempotency_contract', '幂等契约仅适用于 webhook，需明确接收端去重及 1-604800 秒保留期', 'NOTIFICATION_CHANNEL_CONFIG_INVALID');
    }
  }
  if (type === 'email') return validateEmailConfig(config, options);
  const output = asRecord(config);
  if (!output) return invalid(undefined, '通知渠道 config 必须是对象', 'NOTIFICATION_CHANNEL_CONFIG_INVALID');
  for (const f of ['webhook_url', 'secret']) {
    if (Object.hasOwn(output, f) && output[f] !== null && typeof output[f] !== 'string') return invalid(f, `${f} 必须为字符串或 null`, 'NOTIFICATION_CHANNEL_CONFIG_INVALID');
  }
  return { valid: true, config: output };
}
