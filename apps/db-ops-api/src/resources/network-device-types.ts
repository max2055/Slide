import { isIP } from 'node:net';
import type { HertzBeatResourceSummary } from '../monitoring/hertzbeat/contract.js';
import { SNMP_AUTH_PROTOCOLS, SNMP_PRIVACY_PROTOCOLS } from '../network-devices/snmp-types.js';
import { createCredentialSshHostVerifier } from '../security/ssh-host-key.js';

export type NetworkDeviceVendor = 'huawei' | 'cisco';
export type NetworkDeviceStatus = 'unknown' | 'online' | 'offline' | 'error' | 'unreachable';
export type SnmpV3SecurityLevel = 'noAuthNoPriv' | 'authNoPriv' | 'authPriv';
export type InterfaceStatus = 'up' | 'down' | 'testing' | 'unknown';
export type NetworkDeviceCredentialProtocol = 'snmpv2c' | 'snmpv3' | 'ssh';

export interface SnmpV2CredentialInput { protocol?: 'snmpv2c'; version?: 2; community: string; }
export interface SnmpV3CredentialInput {
  protocol?: 'snmpv3'; username: string; securityLevel: SnmpV3SecurityLevel;
  authProtocol?: 'MD5' | 'SHA'; authSecret?: string; privacyProtocol?: 'DES' | 'AES'; privacySecret?: string;
}
export interface SshCredentialInput {
  protocol?: 'ssh'; credentialType: 'password' | 'key'; username: string; credentialValue: string;
  sshTrustMode?: string | null; hostKeyFingerprint?: string;
}
export interface NetworkDeviceBaseFields {
  label?: string | null; site?: string | null; model?: string | null; osVersion?: string | null;
  serialNumber?: string | null; snmpPort?: number; sshPort?: number; collectionEnabled?: boolean;
  snmpv3?: SnmpV3CredentialInput; snmpv2c?: SnmpV2CredentialInput; ssh?: SshCredentialInput;
}
export interface NetworkDeviceCreateInput extends NetworkDeviceBaseFields {
  name: string; host: string; vendor: NetworkDeviceVendor; createdBy?: number | null;
}
export interface NetworkDeviceUpdateInput extends NetworkDeviceBaseFields {
  sshTrust?: { mode: string; fingerprint?: string }; name?: string; host?: string; vendor?: NetworkDeviceVendor;
}
export interface NetworkDeviceRow {
  id: number; name: string; label: string | null; host: string; site: string | null; vendor: NetworkDeviceVendor;
  model: string | null; os_version: string | null; serial_number: string | null; snmp_port: number; ssh_port: number;
  status: NetworkDeviceStatus; last_check_at: Date | null; collection_enabled: number; created_at: Date; updated_at: Date;
}
export interface NetworkDevicePublicDto extends Omit<NetworkDeviceRow, 'collection_enabled'> {
  collection_enabled: boolean; snmpVersion?: 2 | 3 | null; hasSnmpCredential: boolean; hasSshCredential: boolean;
  sshCredentialType?: string | null; sshTrustMode?: string | null; hostKeyFingerprint?: string | null; hertzbeat?: HertzBeatResourceSummary;
}
export interface ConfigBackupSummary {
  id: number; deviceId: number; versionNo: number; contentSha256: string; sourceProtocol: 'ssh';
  collectedAt: string; sizeBytes: number; redactionStatus: 'redacted' | 'unredacted' | 'failed';
}

const MAX_TEXT = 255, MAX_SECRET = 512, MAX_SSH_PRIVATE_KEY = 8192;
const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function text(value: unknown, field: string, required = false): string | undefined {
  if (value == null || value === '') { if (required) throw new Error(`${field.toUpperCase()}_REQUIRED`); return undefined; }
  if (typeof value !== 'string' || !value.trim().length || value.length > MAX_TEXT) throw new Error(`${field.toUpperCase()}_INVALID`);
  return value.trim();
}
const nullableText = (v: unknown, field: string): string | null | undefined => v === null ? null : text(v, field);

export function validateNetworkHost(value: unknown): string {
  const norm = text(value, 'host', true)!.toLowerCase();
  if (norm === 'localhost' || norm.endsWith('.localhost') || ((/[\s/\\[\]():]/.test(norm) || !HOSTNAME_RE.test(norm)) && !isIP(norm))) {
    throw new Error('NETWORK_DEVICE_HOST_INVALID');
  }
  return norm;
}

export function validatePort(value: unknown, field: string, defaultValue: number): number {
  const port = value == null ? defaultValue : Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${field.toUpperCase()}_INVALID`);
  return port;
}

export function validateSnmpV3Credential(input: unknown): SnmpV3CredentialInput {
  if (!input || typeof input !== 'object') throw new Error('SNMPV3_CREDENTIAL_REQUIRED');
  const v = input as Record<string, unknown>, username = text(v.username, 'snmp_username', true)!;
  if (username.length > 64 || !/^[\x21-\x7e]+$/.test(username)) throw new Error('SNMPV3_USERNAME_INVALID');
  const securityLevel = v.securityLevel;
  if (securityLevel !== 'noAuthNoPriv' && securityLevel !== 'authNoPriv' && securityLevel !== 'authPriv') throw new Error('SNMPV3_SECURITY_LEVEL_INVALID');
  const authProtocol = v.authProtocol as SnmpV3CredentialInput['authProtocol'], privacyProtocol = v.privacyProtocol as SnmpV3CredentialInput['privacyProtocol'];
  if (securityLevel !== 'noAuthNoPriv') {
    if (!(SNMP_AUTH_PROTOCOLS as readonly unknown[]).includes(authProtocol ?? '')) throw new Error('SNMPV3_AUTH_PROTOCOL_INVALID');
    if (typeof v.authSecret !== 'string' || v.authSecret.length < 8 || v.authSecret.length > MAX_SECRET) throw new Error('SNMPV3_AUTH_SECRET_INVALID');
  }
  if (securityLevel === 'authPriv') {
    if (!(SNMP_PRIVACY_PROTOCOLS as readonly unknown[]).includes(privacyProtocol ?? '')) throw new Error('SNMPV3_PRIVACY_PROTOCOL_INVALID');
    if (typeof v.privacySecret !== 'string' || v.privacySecret.length < 8 || v.privacySecret.length > MAX_SECRET) throw new Error('SNMPV3_PRIVACY_SECRET_INVALID');
  }
  return {
    protocol: 'snmpv3', username, securityLevel,
    authProtocol: securityLevel === 'noAuthNoPriv' ? undefined : authProtocol, authSecret: securityLevel === 'noAuthNoPriv' ? undefined : v.authSecret as string,
    privacyProtocol: securityLevel === 'authPriv' ? privacyProtocol : undefined, privacySecret: securityLevel === 'authPriv' ? v.privacySecret as string : undefined,
  };
}

export function validateSnmpV2Credential(input: unknown): SnmpV2CredentialInput {
  if (!input || typeof input !== 'object') throw new Error('SNMPV2C_CREDENTIAL_REQUIRED');
  const v = input as Record<string, unknown>;
  if (v.version !== undefined && v.version !== 2) throw new Error('SNMP_UNSUPPORTED_SECURITY');
  const community = v.community ?? v.communityString;
  if (typeof community !== 'string' || !community.trim().length || community.length > MAX_SECRET || /[\u0000-\u001f\u007f]/.test(community)) {
    throw new Error('SNMPV2C_COMMUNITY_INVALID');
  }
  return { protocol: 'snmpv2c', version: 2, community: community.trim() };
}

export function validateSshCredential(input: unknown): SshCredentialInput {
  if (!input || typeof input !== 'object') throw new Error('SSH_CREDENTIAL_REQUIRED');
  const v = input as Record<string, unknown>;
  if (v.credentialType !== 'password' && v.credentialType !== 'key') throw new Error('SSH_CREDENTIAL_TYPE_INVALID');
  const username = text(v.username, 'ssh_username', true)!, maxLen = v.credentialType === 'key' ? MAX_SSH_PRIVATE_KEY : MAX_SECRET;
  if (typeof v.credentialValue !== 'string' || !v.credentialValue.length || v.credentialValue.length > maxLen) throw new Error('SSH_CREDENTIAL_VALUE_INVALID');
  if (v.credentialType === 'key' && (v.hostKeyFingerprint != null || (v.sshTrustMode != null && v.sshTrustMode !== 'pending'))) {
    createCredentialSshHostVerifier('key', v.hostKeyFingerprint, v.sshTrustMode);
  }
  const fingerprint = text(typeof v.hostKeyFingerprint === 'string' && !v.hostKeyFingerprint.trim() ? undefined : v.hostKeyFingerprint, 'ssh_host_key_fingerprint');
  if (fingerprint !== undefined && !/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint.replace(/=+$/, ''))) throw new Error('SSH_HOST_KEY_FINGERPRINT_REQUIRED');
  return { protocol: 'ssh', credentialType: v.credentialType, username, credentialValue: v.credentialValue, sshTrustMode: v.sshTrustMode as string | undefined, hostKeyFingerprint: fingerprint };
}

function parseSnmpCredentials(v: Record<string, unknown>): Pick<NetworkDeviceUpdateInput, 'snmpv2c' | 'snmpv3'> {
  const aliases = ['snmpv2c', 'snmpv2', 'snmpv3', 'snmp'].filter((k) => v[k] !== undefined);
  if (aliases.length > 1) throw new Error('SNMP_CREDENTIAL_CONFLICT');
  if (v.version !== undefined && v.version !== 2 && v.version !== 3) throw new Error('SNMP_UNSUPPORTED_SECURITY');
  if (!aliases.length) {
    if (v.version !== undefined) throw new Error(v.version === 2 ? 'SNMPV2C_CREDENTIAL_REQUIRED' : 'SNMPV3_CREDENTIAL_REQUIRED');
    return {};
  }
  const key = aliases[0], raw = v[key], explicit = key === 'snmpv2c' || key === 'snmpv2' ? 2 : key === 'snmpv3' ? 3 : undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error((explicit ?? v.version) === 2 ? 'SNMPV2C_CREDENTIAL_REQUIRED' : 'SNMPV3_CREDENTIAL_REQUIRED');
  const c = raw as Record<string, unknown>;
  if ((c.version !== undefined && c.version !== 2 && c.version !== 3) || (c.protocol !== undefined && c.protocol !== 'snmpv2c' && c.protocol !== 'snmpv3')) throw new Error('SNMP_UNSUPPORTED_SECURITY');
  const hasComm = c.community !== undefined || c.communityString !== undefined;
  const hasV3 = ['username', 'securityLevel', 'authProtocol', 'authSecret', 'privacyProtocol', 'privacySecret'].some((f) => c[f] !== undefined);
  const hints = [explicit, v.version, c.version, c.protocol === 'snmpv2c' ? 2 : c.protocol === 'snmpv3' ? 3 : undefined, hasComm ? 2 : undefined, hasV3 ? 3 : undefined].filter((x) => x !== undefined);
  if (new Set(hints).size > 1 || (c.community !== undefined && c.communityString !== undefined && c.community !== c.communityString)) throw new Error('SNMP_CREDENTIAL_CONFLICT');
  return hints[0] === 2 ? { snmpv2c: validateSnmpV2Credential(raw) } : { snmpv3: validateSnmpV3Credential(raw) };
}

function aliasedValue(v: Record<string, unknown>, key: string, field: string): unknown {
  if (v[key] !== undefined && v[field] !== undefined && v[key] !== v[field]) throw new Error('NETWORK_DEVICE_ALIAS_CONFLICT');
  return v[key] !== undefined ? v[key] : v[field];
}

export function parseNetworkDeviceCreateInput(input: unknown): NetworkDeviceCreateInput {
  if (!input || typeof input !== 'object') throw new Error('NETWORK_DEVICE_INPUT_INVALID');
  const v = input as Record<string, unknown>, vendor = v.vendor ?? 'huawei';
  if (vendor !== 'huawei' && vendor !== 'cisco') throw new Error('NETWORK_DEVICE_VENDOR_UNSUPPORTED');
  if (v.collectionEnabled != null && typeof v.collectionEnabled !== 'boolean') throw new Error('COLLECTION_ENABLED_INVALID');
  return {
    name: text(v.name, 'name', true)!, label: nullableText(v.label, 'label'), host: validateNetworkHost(v.host),
    site: nullableText(v.site, 'site'), vendor, model: nullableText(v.model, 'model'),
    osVersion: nullableText(aliasedValue(v, 'osVersion', 'os_version'), 'os_version'),
    serialNumber: nullableText(aliasedValue(v, 'serialNumber', 'serial_number'), 'serial_number'),
    snmpPort: validatePort(v.snmpPort ?? v.snmp_port, 'snmp_port', 161), sshPort: validatePort(v.sshPort ?? v.ssh_port, 'ssh_port', 22),
    collectionEnabled: v.collectionEnabled == null ? true : Boolean(v.collectionEnabled),
    ...parseSnmpCredentials(v), ssh: v.ssh == null ? undefined : validateSshCredential(v.ssh),
    createdBy: v.createdBy == null ? null : Number(v.createdBy),
  };
}

export function parseNetworkDeviceUpdateInput(input: unknown): NetworkDeviceUpdateInput {
  if (!input || typeof input !== 'object') throw new Error('NETWORK_DEVICE_INPUT_INVALID');
  const v = input as Record<string, unknown>, result: NetworkDeviceUpdateInput = {};
  if (v.sshTrust !== undefined) {
    const trust = v.sshTrust as Record<string, unknown>;
    if (!trust || typeof trust !== 'object' || (trust.mode !== 'pinned' && trust.mode !== 'insecure')) throw new Error('SSH_TRUST_MODE_INVALID');
    createCredentialSshHostVerifier('key', trust.fingerprint, trust.mode);
    result.sshTrust = { mode: trust.mode, fingerprint: trust.fingerprint as string | undefined };
  }
  if (v.name !== undefined) result.name = text(v.name, 'name', true)!;
  for (const [k, f] of [['label', 'label'], ['site', 'site'], ['model', 'model'], ['osVersion', 'os_version'], ['serialNumber', 'serial_number']] as const) {
    if (v[k] !== undefined || v[f] !== undefined) (result as any)[k] = nullableText(aliasedValue(v, k, f), f);
  }
  if (v.host !== undefined) result.host = validateNetworkHost(v.host);
  if (v.vendor !== undefined) { if (v.vendor !== 'huawei' && v.vendor !== 'cisco') throw new Error('NETWORK_DEVICE_VENDOR_UNSUPPORTED'); result.vendor = v.vendor; }
  if (v.snmpPort !== undefined || v.snmp_port !== undefined) result.snmpPort = validatePort(v.snmpPort ?? v.snmp_port, 'snmp_port', 161);
  if (v.sshPort !== undefined || v.ssh_port !== undefined) result.sshPort = validatePort(v.sshPort ?? v.ssh_port, 'ssh_port', 22);
  if (v.collectionEnabled !== undefined) { if (typeof v.collectionEnabled !== 'boolean') throw new Error('COLLECTION_ENABLED_INVALID'); result.collectionEnabled = v.collectionEnabled; }
  Object.assign(result, parseSnmpCredentials(v));
  if (v.ssh !== undefined) result.ssh = validateSshCredential(v.ssh);
  return result;
}

export function validateConfigBackupSize(size: number): void {
  if (!Number.isSafeInteger(size) || size < 0 || size > 2 * 1024 * 1024) throw new Error('CONFIG_BACKUP_TOO_LARGE');
}
