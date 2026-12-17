import { createCredentialSshHostVerifier } from '../security/ssh-host-key.js';
import { isIP } from 'node:net';
import { SNMP_AUTH_PROTOCOLS, SNMP_PRIVACY_PROTOCOLS } from '../network-devices/snmp-types.js';
import type { HertzBeatResourceSummary } from '../monitoring/hertzbeat/contract.js';

export type NetworkDeviceVendor = 'huawei' | 'cisco';
export type NetworkDeviceStatus = 'unknown' | 'online' | 'offline' | 'error' | 'unreachable';
export type SnmpV3SecurityLevel = 'noAuthNoPriv' | 'authNoPriv' | 'authPriv';
export type InterfaceStatus = 'up' | 'down' | 'testing' | 'unknown';
export type NetworkDeviceCredentialProtocol = 'snmpv2c' | 'snmpv3' | 'ssh';

export interface SnmpV2CredentialInput {
  protocol?: 'snmpv2c';
  version?: 2;
  community: string;
}

export interface SnmpV3CredentialInput {
  protocol?: 'snmpv3';
  username: string;
  securityLevel: SnmpV3SecurityLevel;
  /** Matches the algorithms exposed by the net-snmp adapter. */
  authProtocol?: 'MD5' | 'SHA';
  authSecret?: string;
  privacyProtocol?: 'DES' | 'AES';
  privacySecret?: string;
}

export interface SshCredentialInput {
  protocol?: 'ssh';
  credentialType: 'password' | 'key';
  username: string;
  credentialValue: string;
  sshTrustMode?: string | null;
  hostKeyFingerprint?: string;
}

export interface NetworkDeviceCreateInput {
  name: string;
  label?: string | null;
  host: string;
  site?: string | null;
  vendor: NetworkDeviceVendor;
  model?: string | null;
  osVersion?: string | null;
  serialNumber?: string | null;
  snmpPort?: number;
  sshPort?: number;
  collectionEnabled?: boolean;
  snmpv3?: SnmpV3CredentialInput;
  snmpv2c?: SnmpV2CredentialInput;
  ssh?: SshCredentialInput;
  createdBy?: number | null;
}

export interface NetworkDeviceUpdateInput {
  sshTrust?: { mode: string; fingerprint?: string };
  name?: string;
  label?: string | null;
  host?: string;
  site?: string | null;
  vendor?: NetworkDeviceVendor;
  model?: string | null;
  osVersion?: string | null;
  serialNumber?: string | null;
  snmpPort?: number;
  sshPort?: number;
  collectionEnabled?: boolean;
  snmpv3?: SnmpV3CredentialInput;
  snmpv2c?: SnmpV2CredentialInput;
  ssh?: SshCredentialInput;
}

export interface NetworkDeviceRow {
  id: number;
  name: string;
  label: string | null;
  host: string;
  site: string | null;
  vendor: NetworkDeviceVendor;
  model: string | null;
  os_version: string | null;
  serial_number: string | null;
  snmp_port: number;
  ssh_port: number;
  status: NetworkDeviceStatus;
  last_check_at: Date | null;
  collection_enabled: number;
  created_at: Date;
  updated_at: Date;
}

export interface NetworkDevicePublicDto extends Omit<NetworkDeviceRow, 'collection_enabled'> {
  collection_enabled: boolean;
  snmpVersion?: 2 | 3 | null;
  hasSnmpCredential: boolean;
  hasSshCredential: boolean;
  sshCredentialType?: string | null;
  sshTrustMode?: string | null;
  hostKeyFingerprint?: string | null;
  hertzbeat?: HertzBeatResourceSummary;
}

export interface ConfigBackupSummary {
  id: number;
  deviceId: number;
  versionNo: number;
  contentSha256: string;
  sourceProtocol: 'ssh';
  collectedAt: string;
  sizeBytes: number;
  redactionStatus: 'redacted' | 'unredacted' | 'failed';
}

const MAX_TEXT = 255;
const MAX_SECRET = 512;
// Fits RSA-4096 PEM and remains below TEXT storage after UTF-8 + hex encryption.
const MAX_SSH_PRIVATE_KEY = 8192;

function text(value: unknown, field: string, required = false): string | undefined {
  if (value == null || value === '') {
    if (required) throw new Error(`${field.toUpperCase()}_REQUIRED`);
    return undefined;
  }
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > MAX_TEXT) {
    throw new Error(`${field.toUpperCase()}_INVALID`);
  }
  return value.trim();
}

function nullableText(value: unknown, field: string): string | null | undefined {
  if (value === null) return null;
  return text(value, field);
}

export function validateNetworkHost(value: unknown): string {
  const host = text(value, 'host', true)!;
  const normalized = host.toLowerCase();
  if (normalized === 'localhost' || normalized.endsWith('.localhost') || /[\s/\\[\]():]/.test(normalized) && !isIP(normalized)) {
    throw new Error('NETWORK_DEVICE_HOST_INVALID');
  }
  if (!isIP(normalized) && !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(normalized)) {
    throw new Error('NETWORK_DEVICE_HOST_INVALID');
  }
  return normalized;
}

export function validatePort(value: unknown, field: string, defaultValue: number): number {
  const port = value == null ? defaultValue : Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${field.toUpperCase()}_INVALID`);
  return port;
}

export function validateSnmpV3Credential(input: unknown): SnmpV3CredentialInput {
  if (!input || typeof input !== 'object') throw new Error('SNMPV3_CREDENTIAL_REQUIRED');
  const value = input as Record<string, unknown>;
  const username = text(value.username, 'snmp_username', true)!;
  if (username.length > 64 || !/^[\x21-\x7e]+$/.test(username)) throw new Error('SNMPV3_USERNAME_INVALID');
  const securityLevel = value.securityLevel;
  if (securityLevel !== 'noAuthNoPriv' && securityLevel !== 'authNoPriv' && securityLevel !== 'authPriv') {
    throw new Error('SNMPV3_SECURITY_LEVEL_INVALID');
  }
  const authProtocol = value.authProtocol as SnmpV3CredentialInput['authProtocol'];
  const privacyProtocol = value.privacyProtocol as SnmpV3CredentialInput['privacyProtocol'];
  if (securityLevel !== 'noAuthNoPriv') {
    if (!(SNMP_AUTH_PROTOCOLS as readonly unknown[]).includes(authProtocol ?? '')) throw new Error('SNMPV3_AUTH_PROTOCOL_INVALID');
    if (typeof value.authSecret !== 'string' || value.authSecret.length < 8 || value.authSecret.length > MAX_SECRET) throw new Error('SNMPV3_AUTH_SECRET_INVALID');
  }
  if (securityLevel === 'authPriv') {
    if (!(SNMP_PRIVACY_PROTOCOLS as readonly unknown[]).includes(privacyProtocol ?? '')) throw new Error('SNMPV3_PRIVACY_PROTOCOL_INVALID');
    if (typeof value.privacySecret !== 'string' || value.privacySecret.length < 8 || value.privacySecret.length > MAX_SECRET) throw new Error('SNMPV3_PRIVACY_SECRET_INVALID');
  }
  return {
    protocol: 'snmpv3', username, securityLevel,
    authProtocol: securityLevel === 'noAuthNoPriv' ? undefined : authProtocol,
    authSecret: securityLevel === 'noAuthNoPriv' ? undefined : value.authSecret as string,
    privacyProtocol: securityLevel === 'authPriv' ? privacyProtocol : undefined,
    privacySecret: securityLevel === 'authPriv' ? value.privacySecret as string : undefined,
  };
}

export function validateSnmpV2Credential(input: unknown): SnmpV2CredentialInput {
  if (!input || typeof input !== 'object') throw new Error('SNMPV2C_CREDENTIAL_REQUIRED');
  const value = input as Record<string, unknown>;
  if (value.version !== undefined && value.version !== 2) throw new Error('SNMP_UNSUPPORTED_SECURITY');
  const community = value.community ?? value.communityString;
  if (typeof community !== 'string' || community.trim().length === 0 || community.length > MAX_SECRET || /[\u0000-\u001f\u007f]/.test(community)) {
    throw new Error('SNMPV2C_COMMUNITY_INVALID');
  }
  return { protocol: 'snmpv2c', version: 2, community: community.trim() };
}

export function validateSshCredential(input: unknown): SshCredentialInput {
  if (!input || typeof input !== 'object') throw new Error('SSH_CREDENTIAL_REQUIRED');
  const value = input as Record<string, unknown>;
  if (value.credentialType !== 'password' && value.credentialType !== 'key') throw new Error('SSH_CREDENTIAL_TYPE_INVALID');
  const username = text(value.username, 'ssh_username', true)!;
  const maxLength = value.credentialType === 'key' ? MAX_SSH_PRIVATE_KEY : MAX_SECRET;
  if (typeof value.credentialValue !== 'string' || value.credentialValue.length === 0 || value.credentialValue.length > maxLength) throw new Error('SSH_CREDENTIAL_VALUE_INVALID');
  if (value.credentialType === 'key' && (value.hostKeyFingerprint != null || value.sshTrustMode != null && value.sshTrustMode !== 'pending')) createCredentialSshHostVerifier('key', value.hostKeyFingerprint, value.sshTrustMode);
  const rawFingerprint = typeof value.hostKeyFingerprint === 'string' && !value.hostKeyFingerprint.trim()
    ? undefined
    : value.hostKeyFingerprint;
  const fingerprint = text(rawFingerprint, 'ssh_host_key_fingerprint');
  if (fingerprint !== undefined && !/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint.replace(/=+$/, ''))) throw new Error('SSH_HOST_KEY_FINGERPRINT_REQUIRED');
  return { protocol: 'ssh', credentialType: value.credentialType, username, credentialValue: value.credentialValue, sshTrustMode: value.sshTrustMode as string | undefined, hostKeyFingerprint: fingerprint };
}

/** Creation and updates share one discriminator; ambiguous input never chooses a winner. */
function parseSnmpCredentials(value: Record<string, unknown>): Pick<NetworkDeviceUpdateInput, 'snmpv2c' | 'snmpv3'> {
  const aliases = ['snmpv2c', 'snmpv2', 'snmpv3', 'snmp'].filter(key => value[key] !== undefined);
  if (aliases.length > 1) throw new Error('SNMP_CREDENTIAL_CONFLICT');
  const version = value.version;
  if (version !== undefined && version !== 2 && version !== 3) throw new Error('SNMP_UNSUPPORTED_SECURITY');
  if (!aliases.length) {
    if (version !== undefined) throw new Error(version === 2 ? 'SNMPV2C_CREDENTIAL_REQUIRED' : 'SNMPV3_CREDENTIAL_REQUIRED');
    return {};
  }
  const key = aliases[0];
  const raw = value[key];
  const explicitVersion = key === 'snmpv2c' || key === 'snmpv2' ? 2 : key === 'snmpv3' ? 3 : undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error((explicitVersion ?? version) === 2 ? 'SNMPV2C_CREDENTIAL_REQUIRED' : 'SNMPV3_CREDENTIAL_REQUIRED');
  }
  const credential = raw as Record<string, unknown>;
  if (credential.version !== undefined && credential.version !== 2 && credential.version !== 3) throw new Error('SNMP_UNSUPPORTED_SECURITY');
  if (credential.protocol !== undefined && credential.protocol !== 'snmpv2c' && credential.protocol !== 'snmpv3') throw new Error('SNMP_UNSUPPORTED_SECURITY');
  const hasCommunity = credential.community !== undefined || credential.communityString !== undefined;
  const hasV3 = ['username', 'securityLevel', 'authProtocol', 'authSecret', 'privacyProtocol', 'privacySecret'].some(field => credential[field] !== undefined);
  const hints = [explicitVersion, version, credential.version,
    credential.protocol === 'snmpv2c' ? 2 : credential.protocol === 'snmpv3' ? 3 : undefined,
    hasCommunity ? 2 : undefined, hasV3 ? 3 : undefined].filter(v => v !== undefined);
  if (new Set(hints).size > 1 || credential.community !== undefined && credential.communityString !== undefined && credential.community !== credential.communityString) {
    throw new Error('SNMP_CREDENTIAL_CONFLICT');
  }
  return hints[0] === 2 ? { snmpv2c: validateSnmpV2Credential(raw) } : { snmpv3: validateSnmpV3Credential(raw) };
}

// Preserve explicit null; when both spellings are supplied, require identical values.
function aliasedValue(value: Record<string, unknown>, key: string, field: string): unknown {
  if (value[key] !== undefined && value[field] !== undefined && value[key] !== value[field]) {
    throw new Error('NETWORK_DEVICE_ALIAS_CONFLICT');
  }
  return value[key] !== undefined ? value[key] : value[field];
}

export function parseNetworkDeviceCreateInput(input: unknown): NetworkDeviceCreateInput {
  if (!input || typeof input !== 'object') throw new Error('NETWORK_DEVICE_INPUT_INVALID');
  const value = input as Record<string, unknown>;
  const vendor = value.vendor ?? 'huawei';
  if (vendor !== 'huawei' && vendor !== 'cisco') throw new Error('NETWORK_DEVICE_VENDOR_UNSUPPORTED');
  const { snmpv2c, snmpv3 } = parseSnmpCredentials(value);
  const ssh = value.ssh == null ? undefined : validateSshCredential(value.ssh);
  return {
    name: text(value.name, 'name', true)!, label: nullableText(value.label, 'label'), host: validateNetworkHost(value.host),
    site: nullableText(value.site, 'site'), vendor: vendor as NetworkDeviceVendor, model: nullableText(value.model, 'model'),
    osVersion: nullableText(aliasedValue(value, 'osVersion', 'os_version'), 'os_version'), serialNumber: nullableText(aliasedValue(value, 'serialNumber', 'serial_number'), 'serial_number'),
    snmpPort: validatePort(value.snmpPort ?? value.snmp_port, 'snmp_port', 161), sshPort: validatePort(value.sshPort ?? value.ssh_port, 'ssh_port', 22),
    collectionEnabled: value.collectionEnabled == null ? true : (() => {
      if (typeof value.collectionEnabled !== 'boolean') throw new Error('COLLECTION_ENABLED_INVALID');
      return value.collectionEnabled;
    })(), snmpv3, snmpv2c, ssh,
    createdBy: value.createdBy == null ? null : Number(value.createdBy),
  };
}

export function parseNetworkDeviceUpdateInput(input: unknown): NetworkDeviceUpdateInput {
  if (!input || typeof input !== 'object') throw new Error('NETWORK_DEVICE_INPUT_INVALID');
  const value = input as Record<string, unknown>;
  const result: NetworkDeviceUpdateInput = {};
  if (value.sshTrust !== undefined) {
    const trust = value.sshTrust as Record<string, unknown>;
    if (!trust || typeof trust !== 'object' || trust.mode !== 'pinned' && trust.mode !== 'insecure') throw new Error('SSH_TRUST_MODE_INVALID');
    createCredentialSshHostVerifier('key', trust.fingerprint, trust.mode);
    result.sshTrust = { mode: trust.mode as string, fingerprint: trust.fingerprint as string | undefined };
  }
  if (value.name !== undefined) result.name = text(value.name, 'name', true)!;
  for (const [key, field] of [['label', 'label'], ['site', 'site'], ['model', 'model'], ['osVersion', 'os_version'], ['serialNumber', 'serial_number']] as const) {
    if (value[key] !== undefined || value[field] !== undefined) (result as any)[key] = nullableText(aliasedValue(value, key, field), field);
  }
  if (value.host !== undefined) result.host = validateNetworkHost(value.host);
  if (value.vendor !== undefined) { if (value.vendor !== 'huawei' && value.vendor !== 'cisco') throw new Error('NETWORK_DEVICE_VENDOR_UNSUPPORTED'); result.vendor = value.vendor; }
  if (value.snmpPort !== undefined || value.snmp_port !== undefined) result.snmpPort = validatePort(value.snmpPort ?? value.snmp_port, 'snmp_port', 161);
  if (value.sshPort !== undefined || value.ssh_port !== undefined) result.sshPort = validatePort(value.sshPort ?? value.ssh_port, 'ssh_port', 22);
  if (value.collectionEnabled !== undefined) { if (typeof value.collectionEnabled !== 'boolean') throw new Error('COLLECTION_ENABLED_INVALID'); result.collectionEnabled = value.collectionEnabled; }
  Object.assign(result, parseSnmpCredentials(value));
  if (value.ssh !== undefined) result.ssh = validateSshCredential(value.ssh);
  return result;
}

export function validateConfigBackupSize(size: number): void {
  if (!Number.isSafeInteger(size) || size < 0 || size > 2 * 1024 * 1024) throw new Error('CONFIG_BACKUP_TOO_LARGE');
}
