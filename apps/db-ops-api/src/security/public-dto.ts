import { applicableNotificationConfig } from '../notification-channel-config.js';
import { decryptData } from '../db-connection.js';
import { isCredentialRotationRequired } from '../credential-rotation.js';
import type { HertzBeatResourceSummary } from '../monitoring/hertzbeat/contract.js';

const HERTZBEAT_SYNC_STATUSES = new Set(['none', 'creating', 'synced', 'remote_missing', 'sync_failed']);
const HERTZBEAT_STRIP_KEYS = ['hertzbeat_monitor_id', 'hertzbeat_app', 'hertzbeat_sync_status', 'hertzbeat_owner_key', 'hertzbeat_monitor_host', 'hertzbeat_monitor_port', 'hertzbeat_collection_interval', 'hertzbeat_bound_at_ms', 'hertzbeat_last_error', 'hertzbeat'];

const hasText = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const nonEmptyStr = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const validIntRange = (v: unknown, min: number, max: number): number | null => {
  const n = typeof v === 'number' ? v : v != null ? Number(v) : NaN;
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
};

function projectHertzBeatSummary(row: Record<string, unknown>): HertzBeatResourceSummary | undefined {
  if (row.hertzbeat && typeof row.hertzbeat === 'object' && !Array.isArray(row.hertzbeat)) {
    const e = row.hertzbeat as Record<string, unknown>;
    return {
      monitorId: typeof e.monitorId === 'number' && Number.isSafeInteger(e.monitorId) && e.monitorId > 0 ? e.monitorId : null,
      app: nonEmptyStr(e.app),
      syncStatus: (typeof e.syncStatus === 'string' && HERTZBEAT_SYNC_STATUSES.has(e.syncStatus) ? e.syncStatus : 'none') as HertzBeatResourceSummary['syncStatus'],
      ownership: e.ownership === 'managed' || e.ownership === 'adopted' ? e.ownership : 'none',
      collectionInterval: typeof e.collectionInterval === 'number' ? (validIntRange(e.collectionInterval, 1, 86_400) ?? 60) : 60,
      monitorHost: nonEmptyStr(e.monitorHost),
      monitorPort: typeof e.monitorPort === 'number' ? validIntRange(e.monitorPort, 1, 65_535) : null,
      lastError: nonEmptyStr(e.lastError),
    };
  }
  if (!Object.hasOwn(row, 'hertzbeat_sync_status') && !Object.hasOwn(row, 'hertzbeat_monitor_id')) return undefined;
  const rawMonitorId = row.hertzbeat_monitor_id != null ? Number(row.hertzbeat_monitor_id) : null;
  const monitorId = rawMonitorId !== null && Number.isSafeInteger(rawMonitorId) && rawMonitorId > 0 ? rawMonitorId : null;
  const rawStatus = typeof row.hertzbeat_sync_status === 'string' ? row.hertzbeat_sync_status : 'none';
  return {
    monitorId,
    app: nonEmptyStr(row.hertzbeat_app),
    syncStatus: (HERTZBEAT_SYNC_STATUSES.has(rawStatus) ? rawStatus : 'none') as HertzBeatResourceSummary['syncStatus'],
    ownership: hasText(row.hertzbeat_owner_key) ? 'managed' : monitorId !== null ? 'adopted' : 'none',
    collectionInterval: validIntRange(row.hertzbeat_collection_interval, 1, 86_400) ?? 60,
    monitorHost: nonEmptyStr(row.hertzbeat_monitor_host),
    monitorPort: validIntRange(row.hertzbeat_monitor_port, 1, 65_535),
    lastError: nonEmptyStr(row.hertzbeat_last_error),
  };
}

function stripKeys(row: Record<string, unknown>, extra: readonly string[]): Record<string, unknown> {
  const omit = new Set([...HERTZBEAT_STRIP_KEYS, ...extra]);
  return Object.fromEntries(Object.entries(row).filter(([k]) => !omit.has(k)));
}

function isRecognizedEnvelope(v: string): boolean {
  const p = v.split(':');
  return (p.length === 5 && p[0] === 'v2' && /^[0-9a-f]{12}$/i.test(p[1]) && /^[0-9a-f]{24}$/i.test(p[2]) && /^[0-9a-f]{32}$/i.test(p[3]) && /^[0-9a-f]*$/i.test(p[4]) && p[4].length % 2 === 0)
    || (p.length === 2 && /^[0-9a-f]{32}$/i.test(p[0]) && /^[0-9a-f]{32,}$/i.test(p[1]) && p[1].length % 2 === 0);
}

function decryptEnvelope(encrypted: unknown): { status: 'empty' | 'opaque' | 'error' } | { status: 'ok'; plaintext: string } {
  if (!hasText(encrypted)) return { status: 'empty' };
  const ciphertext = encrypted.trim();
  if (!isRecognizedEnvelope(ciphertext)) return { status: 'opaque' };
  try {
    const plaintext = decryptData(ciphertext);
    return !hasText(plaintext) ? { status: 'empty' } : { status: 'ok', plaintext };
  } catch { return { status: 'error' }; }
}

function assessCredential(instance: Record<string, unknown>, encrypted: unknown): { hasCredential: boolean; usable: boolean } {
  if (Object.hasOwn(instance, 'password')) {
    if (!hasText(instance.password)) return { hasCredential: false, usable: false };
    return { hasCredential: true, usable: !isCredentialRotationRequired(instance.password.trim()) };
  }
  const dec = decryptEnvelope(encrypted);
  if (dec.status === 'empty') return { hasCredential: false, usable: false };
  if (dec.status !== 'ok') return { hasCredential: true, usable: false };
  return { hasCredential: true, usable: !isCredentialRotationRequired(dec.plaintext) };
}

function assessServerCredential(server: Record<string, unknown>, encrypted: unknown): { hasCredential: boolean; usable: boolean } {
  const dec = decryptEnvelope(encrypted);
  if (dec.status === 'empty') return { hasCredential: false, usable: false };
  if (dec.status !== 'ok' || isCredentialRotationRequired(dec.plaintext)) return { hasCredential: true, usable: false };
  try {
    const parsed = JSON.parse(dec.plaintext) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { hasCredential: true, usable: false };
    const creds = parsed as Record<string, unknown>;
    const userVal = typeof creds.username === 'string' ? creds.username : '';
    const pwdVal = typeof creds.password === 'string' ? creds.password : '';
    const keyVal = typeof creds.privateKey === 'string' ? creds.privateKey : '';
    if (isCredentialRotationRequired(userVal) || isCredentialRotationRequired(pwdVal) || isCredentialRotationRequired(keyVal)) return { hasCredential: true, usable: false };
    if (!hasText(userVal) && !hasText(pwdVal) && !hasText(keyVal)) return { hasCredential: false, usable: false };
    const expectedType = server.credential_type;
    const hasExpected = expectedType === 'password' ? hasText(pwdVal) : expectedType === 'key' ? hasText(keyVal) : hasText(pwdVal) || hasText(keyVal);
    return { hasCredential: true, usable: hasText(userVal) && hasExpected };
  } catch { return { hasCredential: true, usable: false }; }
}

export function publicInstanceDto(instance: Record<string, unknown>) {
  const publicFields = stripKeys(instance, ['password_encrypted', 'connection_string', 'password']);
  const hertzbeat = projectHertzBeatSummary(instance);
  const credential = assessCredential(instance, instance.password_encrypted);
  const instanceStatus = publicFields.status;
  const credentialsReady = credential.usable && hasText(publicFields.username);
  const publicHealthStatus = !credentialsReady ? 'unknown' : instanceStatus === 'error' ? 'error' : instanceStatus === 'pending_credentials' || instanceStatus === 'inactive' ? 'unknown' : (publicFields.health_status ?? 'unknown');
  const readyForHealthScore = credentialsReady && publicHealthStatus !== 'unknown' && publicHealthStatus !== 'error' && instanceStatus !== 'pending_credentials' && instanceStatus !== 'inactive' && instanceStatus !== 'error';
  return {
    ...publicFields, health_status: publicHealthStatus, health_score: readyForHealthScore ? publicFields.health_score : 0,
    hasCredential: credential.hasCredential, credentialUsable: credential.usable, credentialVersion: credential.hasCredential ? 1 : 0,
    ...(hertzbeat ? { hertzbeat } : {}),
  };
}

export function publicServerDto(server: Record<string, unknown>) {
  const publicFields = stripKeys(server, ['credential_encrypted', 'credential_value', 'lifecycle_state', 'removal_requested_at', 'removed_at', 'removed_by', 'physical_occupancy_slot']);
  const hertzbeat = projectHertzBeatSummary(server);
  const credential = assessServerCredential(server, server.credential_encrypted);
  return { ...publicFields, hasCredential: credential.hasCredential, credentialUsable: credential.usable, credentialVersion: credential.hasCredential ? 1 : 0, ...(hertzbeat ? { hertzbeat } : {}) };
}

export function publicNetworkDeviceDto(device: Record<string, unknown>) {
  const aliases: Record<string, string[]> = {
    snmpVersion: ['snmpVersion'], sshCredentialType: ['sshCredentialType'], sshTrustMode: ['sshTrustMode'], hostKeyFingerprint: ['hostKeyFingerprint'],
    id: ['id'], name: ['name'], label: ['label'], host: ['host'], site: ['site'], vendor: ['vendor'], model: ['model'],
    os_version: ['os_version', 'osVersion'], serial_number: ['serial_number', 'serialNumber'], snmp_port: ['snmp_port', 'snmpPort'],
    ssh_port: ['ssh_port', 'sshPort'], status: ['status'], last_check_at: ['last_check_at', 'lastCheckAt'],
    created_at: ['created_at', 'createdAt'], updated_at: ['updated_at', 'updatedAt'],
  };
  const dto: Record<string, unknown> = {};
  for (const [field, names] of Object.entries(aliases)) {
    const source = names.find((name) => Object.hasOwn(device, name) && device[name] !== undefined);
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
