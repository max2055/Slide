export const SNMP_ERROR_CODES = [
  'SNMP_TIMEOUT', 'SNMP_AUTH_FAILED', 'SNMP_UNSUPPORTED_SECURITY', 'SNMP_RESPONSE_INVALID',
  'SNMP_RESPONSE_LIMIT', 'SNMP_TARGET_DENIED', 'SNMP_OID_DENIED', 'SNMP_UNAVAILABLE',
] as const;

export type SnmpErrorCode = typeof SNMP_ERROR_CODES[number];
export type SnmpVersion = 2 | 3;
export type SnmpSecurityLevel = 'authPriv' | 'authNoPriv' | 'noAuthNoPriv';
export const SNMP_AUTH_PROTOCOLS = ['SHA', 'MD5'] as const;
export const SNMP_PRIVACY_PROTOCOLS = ['AES', 'DES'] as const;
export type SnmpAuthProtocol = typeof SNMP_AUTH_PROTOCOLS[number];
export type SnmpPrivacyProtocol = typeof SNMP_PRIVACY_PROTOCOLS[number];

interface SnmpCommonConfig {
  host: string; port: number; timeoutMs?: number; retries?: number; maxRepetitions?: number; signal?: AbortSignal;
}

export interface SnmpV3Config extends SnmpCommonConfig {
  username: string; securityLevel: SnmpSecurityLevel;
  authProtocol?: SnmpAuthProtocol; authSecret?: string; privacyProtocol?: SnmpPrivacyProtocol; privacySecret?: string;
  version?: 3;
}

export interface SnmpV2Config extends SnmpCommonConfig { version: 2; community: string; }
export type SnmpConfig = SnmpV2Config | SnmpV3Config;
export interface SnmpVarbind { oid: string; type?: string | number; value: unknown; }
export interface SnmpTableRow { index: string; values: Record<string, unknown>; }
export interface SnmpProbeResult { reachable: boolean; securityLevel: SnmpSecurityLevel; observedAt: Date; errorCode?: SnmpErrorCode; }
