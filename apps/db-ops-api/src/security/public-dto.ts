import { applicableNotificationConfig } from '../notification-channel-config.js';
import { decryptData } from '../db-connection.js';
import { isCredentialRotationRequired } from '../credential-rotation.js';
import type { HertzBeatResourceSummary } from '../monitoring/hertzbeat/contract.js';

const HERTZBEAT_SYNC_STATUSES = new Set(['none', 'creating', 'synced', 'remote_missing', 'sync_failed']);

function projectHertzBeatSummary(row: Record<string, unknown>): HertzBeatResourceSummary | undefined {
  if (row.hertzbeat && typeof row.hertzbeat === 'object' && !Array.isArray(row.hertzbeat)) {
    const existing = row.hertzbeat as Record<string, unknown>;
    const syncStatus = typeof existing.syncStatus === 'string' && HERTZBEAT_SYNC_STATUSES.has(existing.syncStatus)
      ? existing.syncStatus as HertzBeatResourceSummary['syncStatus']
      : 'none';
    const ownership = existing.ownership === 'managed' || existing.ownership === 'adopted' ? existing.ownership : 'none';
    return {
      monitorId: typeof existing.monitorId === 'number' && Number.isSafeInteger(existing.monitorId) && existing.monitorId > 0
        ? existing.monitorId : null,
      app: typeof existing.app === 'string' && existing.app ? existing.app : null,
      syncStatus,
      ownership,
      collectionInterval: typeof existing.collectionInterval === 'number' && Number.isInteger(existing.collectionInterval) && existing.collectionInterval >= 1 && existing.collectionInterval <= 86_400
        ? existing.collectionInterval : 60,
      monitorHost: typeof existing.monitorHost === 'string' && existing.monitorHost ? existing.monitorHost : null,
      monitorPort: typeof existing.monitorPort === 'number' && Number.isInteger(existing.monitorPort) && existing.monitorPort >= 1 && existing.monitorPort <= 65_535
        ? existing.monitorPort : null,
      lastError: typeof existing.lastError === 'string' && existing.lastError ? existing.lastError : null,
    };
  }
  if (!Object.prototype.hasOwnProperty.call(row, 'hertzbeat_sync_status')
    && !Object.prototype.hasOwnProperty.call(row, 'hertzbeat_monitor_id')) {
    return undefined;
  }
  const rawMonitorId = row.hertzbeat_monitor_id != null ? Number(row.hertzbeat_monitor_id) : null;
  const monitorId = rawMonitorId !== null && Number.isSafeInteger(rawMonitorId) && rawMonitorId > 0 ? rawMonitorId : null;
  const rawStatus = typeof row.hertzbeat_sync_status === 'string' ? row.hertzbeat_sync_status : 'none';
  const syncStatus = (HERTZBEAT_SYNC_STATUSES.has(rawStatus) ? rawStatus : 'none') as HertzBeatResourceSummary['syncStatus'];
  const hasOwner = typeof row.hertzbeat_owner_key === 'string' && row.hertzbeat_owner_key.trim().length > 0;
  const ownership: HertzBeatResourceSummary['ownership'] = hasOwner
    ? 'managed'
    : monitorId !== null ? 'adopted' : 'none';
  const rawInterval = row.hertzbeat_collection_interval != null ? Number(row.hertzbeat_collection_interval) : 60;
  const collectionInterval = Number.isInteger(rawInterval) && rawInterval >= 1 && rawInterval <= 86_400 ? rawInterval : 60;
  const rawPort = row.hertzbeat_monitor_port != null ? Number(row.hertzbeat_monitor_port) : null;
  const monitorPort = rawPort !== null && Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65_535 ? rawPort : null;
  return {
    monitorId,
    app: typeof row.hertzbeat_app === 'string' && row.hertzbeat_app ? row.hertzbeat_app : null,
    syncStatus,
    ownership,
    collectionInterval,
    monitorHost: typeof row.hertzbeat_monitor_host === 'string' && row.hertzbeat_monitor_host ? row.hertzbeat_monitor_host : null,
    monitorPort,
    lastError: typeof row.hertzbeat_last_error === 'string' && row.hertzbeat_last_error ? row.hertzbeat_last_error : null,
  };
}

interface CredentialAssessment {
  /** A secret is stored, even if it cannot currently be decrypted. */
  hasCredential: boolean;
  /** The secret can be used for a health check right now. */
  usable: boolean;
}

function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isV2Envelope(value: string): boolean {
  const parts = value.split(':');
  return parts.length === 5
    && parts[0] === 'v2'
    && /^[0-9a-f]{12}$/i.test(parts[1])
    && /^[0-9a-f]{24}$/i.test(parts[2])
    && /^[0-9a-f]{32}$/i.test(parts[3])
    && /^[0-9a-f]*$/i.test(parts[4])
    && parts[4].length % 2 === 0;
}

function isLegacyEnvelope(value: string): boolean {
  const parts = value.split(':');
  return parts.length === 2
    && /^[0-9a-f]{32}$/i.test(parts[0])
    && /^[0-9a-f]{32,}$/i.test(parts[1])
    && parts[1].length % 2 === 0;
}

function assessCredential(instance: Record<string, unknown>, encrypted: unknown): CredentialAssessment {
  // Internal callers may provide the already decrypted value. Never let that
  // value pass through the public DTO, but use it to avoid guessing from a
  // ciphertext whose plaintext may be empty.
  if (Object.prototype.hasOwnProperty.call(instance, 'password')) {
    if (!hasText(instance.password)) return { hasCredential: false, usable: false };
    if (isCredentialRotationRequired(instance.password.trim())) return { hasCredential: true, usable: false };
    return { hasCredential: true, usable: true };
  }

  if (!hasText(encrypted)) return { hasCredential: false, usable: false };
  const ciphertext = encrypted.trim();
  const recognizable = isV2Envelope(ciphertext) || isLegacyEnvelope(ciphertext);
  if (!recognizable) {
    // Keep presence compatibility with callers that carry an opaque
    // ciphertext, but do not treat it as health evidence we can verify.
    return { hasCredential: true, usable: false };
  }

  try {
    const decrypted = decryptData(ciphertext);
    if (!hasText(decrypted)) return { hasCredential: false, usable: false };
    if (isCredentialRotationRequired(decrypted)) return { hasCredential: true, usable: false };
    return { hasCredential: true, usable: true };
  } catch {
    // The secret is stored, but an invalid/undecryptable envelope cannot back
    // a health observation. Preserve presence while failing readiness closed.
    return { hasCredential: true, usable: false };
  }
}

function assessServerCredential(server: Record<string, unknown>, encrypted: unknown): CredentialAssessment {
  if (!hasText(encrypted)) return { hasCredential: false, usable: false };
  const ciphertext = encrypted.trim();
  const recognizable = isV2Envelope(ciphertext) || isLegacyEnvelope(ciphertext);
  if (!recognizable) {
    return { hasCredential: true, usable: false };
  }

  try {
    const decrypted = decryptData(ciphertext);
    if (!hasText(decrypted)) return { hasCredential: false, usable: false };
    if (isCredentialRotationRequired(decrypted)) return { hasCredential: true, usable: false };
    const parsed = JSON.parse(decrypted) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { hasCredential: true, usable: false };
    }
    const creds = parsed as Record<string, unknown>;
    const username = typeof creds.username === 'string' ? creds.username : '';
    const password = typeof creds.password === 'string' ? creds.password : '';
    const privateKey = typeof creds.privateKey === 'string' ? creds.privateKey : '';
    if (
      isCredentialRotationRequired(username)
      || isCredentialRotationRequired(password)
      || isCredentialRotationRequired(privateKey)
    ) {
      return { hasCredential: true, usable: false };
    }
    if (!hasText(username) && !hasText(password) && !hasText(privateKey)) {
      return { hasCredential: false, usable: false };
    }
    const expectedType = server.credential_type;
    const hasExpectedSecret = expectedType === 'password'
      ? hasText(password)
      : expectedType === 'key'
        ? hasText(privateKey)
        : hasText(password) || hasText(privateKey);
    return { hasCredential: true, usable: hasText(username) && hasExpectedSecret };
  } catch {
    return { hasCredential: true, usable: false };
  }
}

export function publicInstanceDto(instance: Record<string, unknown>) {
  const {
    password_encrypted, connection_string, password: _password,
    hertzbeat_monitor_id: _hmid, hertzbeat_app: _happ, hertzbeat_sync_status: _hst,
    hertzbeat_owner_key: _hok, hertzbeat_monitor_host: _hmh, hertzbeat_monitor_port: _hmp,
    hertzbeat_collection_interval: _hci, hertzbeat_bound_at_ms: _hba, hertzbeat_last_error: _hle,
    hertzbeat: _hb,
    ...publicFields
  } = instance;
  const hertzbeat = projectHertzBeatSummary(instance);
  const credential = assessCredential(instance, password_encrypted);
  const hasCredential = credential.hasCredential;
  const healthStatus = publicFields.health_status ?? 'unknown';
  const instanceStatus = publicFields.status;
  const hasUsername = hasText(publicFields.username);
  const credentialsReady = credential.usable && hasUsername;
  const publicHealthStatus = !credentialsReady
    ? 'unknown'
    : instanceStatus === 'error'
      ? 'error'
      : instanceStatus === 'pending_credentials' || instanceStatus === 'inactive'
        ? 'unknown'
        : healthStatus;
  const readyForHealthScore = credentialsReady
    && publicHealthStatus !== 'unknown'
    && publicHealthStatus !== 'error'
    && instanceStatus !== 'pending_credentials'
    && instanceStatus !== 'inactive'
    && instanceStatus !== 'error';
  return {
    ...publicFields,
    health_status: publicHealthStatus,
    health_score: readyForHealthScore ? publicFields.health_score : 0,
    hasCredential,
    credentialUsable: credential.usable,
    credentialVersion: hasCredential ? 1 : 0,
    ...(hertzbeat ? { hertzbeat } : {}),
  };
}

export function publicServerDto(server: Record<string, unknown>) {
  const {
    credential_encrypted, credential_value: _credentialValue,
    lifecycle_state: _ls, removal_requested_at: _rra, removed_at: _ra,
    removed_by: _rb, physical_occupancy_slot: _pos,
    hertzbeat_monitor_id: _hmid, hertzbeat_app: _happ, hertzbeat_sync_status: _hst,
    hertzbeat_owner_key: _hok, hertzbeat_monitor_host: _hmh, hertzbeat_monitor_port: _hmp,
    hertzbeat_collection_interval: _hci, hertzbeat_bound_at_ms: _hba, hertzbeat_last_error: _hle,
    hertzbeat: _hb,
    ...publicFields
  } = server;
  const hertzbeat = projectHertzBeatSummary(server);
  const credential = assessServerCredential(server, credential_encrypted);
  return {
    ...publicFields,
    hasCredential: credential.hasCredential,
    credentialUsable: credential.usable,
    credentialVersion: credential.hasCredential ? 1 : 0,
    ...(hertzbeat ? { hertzbeat } : {}),
  };
}

/** Network device DTOs never include credential rows or encrypted material. */
export function publicNetworkDeviceDto(device: Record<string, unknown>) {
  // Keep this an allowlist. Network rows may be joined with credential or
  // backup tables, and a blacklist is easy to bypass with a new/camelCase
  // secret column. Only inventory metadata is part of the public contract.
  const aliases: Record<string, string[]> = {
    snmpVersion: ['snmpVersion'],
    sshCredentialType: ['sshCredentialType'], sshTrustMode: ['sshTrustMode'], hostKeyFingerprint: ['hostKeyFingerprint'],
    id: ['id'], name: ['name'], label: ['label'], host: ['host'], site: ['site'],
    vendor: ['vendor'], model: ['model'], os_version: ['os_version', 'osVersion'],
    serial_number: ['serial_number', 'serialNumber'], snmp_port: ['snmp_port', 'snmpPort'],
    ssh_port: ['ssh_port', 'sshPort'], status: ['status'], last_check_at: ['last_check_at', 'lastCheckAt'],
    created_at: ['created_at', 'createdAt'], updated_at: ['updated_at', 'updatedAt'],
  };
  const dto: Record<string, unknown> = {};
  for (const [field, names] of Object.entries(aliases)) {
    const source = names.find((name) => Object.prototype.hasOwnProperty.call(device, name) && device[name] !== undefined);
    if (source) dto[field] = device[source];
  }
  dto.collection_enabled = Boolean(device.collection_enabled ?? device.collectionEnabled);
  dto.hasSnmpCredential = Boolean(device.hasSnmpCredential ?? device.has_snmp_credential);
  dto.hasSshCredential = Boolean(device.hasSshCredential ?? device.has_ssh_credential);
  const hertzbeat = projectHertzBeatSummary(device);
  if (hertzbeat) dto.hertzbeat = hertzbeat;
  return dto;
}

export function publicNotificationDto(channel: Record<string, unknown>) {
  const rawConfig = applicableNotificationConfig(String(channel.type), (channel.config && typeof channel.config === 'object' ? channel.config : {}) as Record<string, unknown>);
  const { secret, secret_encrypted, token, password, password_encrypted, oauth2_refresh_token, oauth2_refresh_token_encrypted, apiKey, webhook_url, webhook_url_encrypted, ...config } = rawConfig;
  let endpoint: string | undefined;
  if (typeof webhook_url === 'string') {
    try { const url = new URL(webhook_url); endpoint = `${url.protocol}//${url.host}`; } catch { endpoint = undefined; }
  }
  return { ...channel, config: { ...config, endpoint, hasWebhook: Boolean(webhook_url || webhook_url_encrypted), hasCredential: Boolean(secret || secret_encrypted || token || password || password_encrypted || oauth2_refresh_token || oauth2_refresh_token_encrypted || apiKey) } };
}
