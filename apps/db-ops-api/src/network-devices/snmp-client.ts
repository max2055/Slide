import { isIP } from 'node:net';
import * as netSnmp from 'net-snmp';
import {
  SNMP_ERROR_CODES, type SnmpConfig, type SnmpErrorCode, type SnmpSecurityLevel,
  type SnmpTableRow, type SnmpV2Config, type SnmpV3Config, type SnmpVarbind,
} from './snmp-types.js';

export interface SnmpSession {
  get(oids: string[]): Promise<unknown>;
  table(rootOid: string, maxRepetitions: number): Promise<unknown>;
  close(): void | Promise<void>;
}
export type SnmpSessionFactory = (config: SnmpConfig) => SnmpSession | Promise<SnmpSession>;
export interface SnmpClientOptions {
  allowedOidRoots?: string[]; maxResponseBytes?: number; minSecretLength?: number;
  allowAuthNoPriv?: boolean; allowNoAuthNoPriv?: boolean; allowLegacyAlgorithms?: boolean;
}
export class SnmpClientError extends Error {
  readonly code: SnmpErrorCode;
  constructor(code: SnmpErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SnmpClientError';
    this.code = code;
  }
}

const OID_PATTERN = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*))+$/;
const DEFAULT_ROOTS = ['1.3.6.1.2.1', '1.3.6.1.4.1.2011'];
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024, DEFAULT_MIN_SECRET_LENGTH = 8;
const DEFAULT_TIMEOUT_MS = 5_000, DEFAULT_RETRIES = 1, DEFAULT_MAX_REPETITIONS = 25;
const SECURITY_LEVELS: Record<SnmpSecurityLevel, netSnmp.SecurityLevel> = {
  authPriv: netSnmp.SecurityLevel.authPriv, authNoPriv: netSnmp.SecurityLevel.authNoPriv, noAuthNoPriv: netSnmp.SecurityLevel.noAuthNoPriv,
};

const isOid = (v: unknown): v is string => typeof v === 'string' && v.length <= 128 && OID_PATTERN.test(v);
const inRange = (v: unknown, min: number, max: number) => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const responseBytes = (v: unknown): number => { try { return Buffer.byteLength(JSON.stringify(v) ?? '', 'utf8'); } catch { return Number.POSITIVE_INFINITY; } };

function normalizeError(error: unknown): SnmpClientError {
  if (error instanceof SnmpClientError) return error;
  const lower = (error instanceof Error ? error.message : String(error)).toLowerCase();
  if (lower.includes('timeout') || lower.includes('timed out')) return new SnmpClientError('SNMP_TIMEOUT', 'SNMP request timed out', { cause: error });
  if (lower.includes('auth') || lower.includes('usm') || lower.includes('security') || /\bnoaccess\b/.test(lower)) return new SnmpClientError('SNMP_AUTH_FAILED', 'SNMP authentication failed', { cause: error });
  return new SnmpClientError('SNMP_RESPONSE_INVALID', 'Invalid SNMP response', { cause: error });
}

function validateConfig(config: SnmpConfig, options: Required<Pick<SnmpClientOptions, 'minSecretLength' | 'allowAuthNoPriv' | 'allowNoAuthNoPriv' | 'allowLegacyAlgorithms'>>): void {
  const reject = (code: SnmpErrorCode, msg: string): never => { throw new SnmpClientError(code, msg); };
  if (!config || ((config as any).version !== undefined && (config as any).version !== 2 && (config as any).version !== 3)) reject('SNMP_UNSUPPORTED_SECURITY', 'SNMP version is unsupported');
  if (typeof config.host !== 'string' || !config.host.trim() || /[\u0000-\u001f\u007f]/.test(config.host)) reject('SNMP_TARGET_DENIED', 'SNMP target host is invalid');
  if (!inRange(config.port, 1, 65_535)) reject('SNMP_TARGET_DENIED', 'SNMP target port is invalid');
  if (config.timeoutMs !== undefined && !inRange(config.timeoutMs, 250, 30_000)) reject('SNMP_UNSUPPORTED_SECURITY', 'SNMP timeout is outside the permitted range');
  if (config.retries !== undefined && !inRange(config.retries, 0, 3)) reject('SNMP_UNSUPPORTED_SECURITY', 'SNMP retries are outside the permitted range');
  if (config.maxRepetitions !== undefined && !inRange(config.maxRepetitions, 1, 50)) reject('SNMP_UNSUPPORTED_SECURITY', 'SNMP max repetitions are outside the permitted range');
  if ((config as any).version === 2) {
    const community = (config as SnmpV2Config).community;
    if (typeof community !== 'string' || !community.length || community.length > 512 || /[\u0000-\u001f\u007f]/.test(community)) reject('SNMP_UNSUPPORTED_SECURITY', 'SNMPv2c community is invalid');
    return;
  }
  const v3 = config as SnmpV3Config;
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(v3.username)) reject('SNMP_UNSUPPORTED_SECURITY', 'SNMPv3 username is invalid');
  if (!['authPriv', 'authNoPriv', 'noAuthNoPriv'].includes(v3.securityLevel)) reject('SNMP_UNSUPPORTED_SECURITY', 'SNMPv3 security level is unsupported');
  if (v3.securityLevel === 'noAuthNoPriv' && !options.allowNoAuthNoPriv) reject('SNMP_UNSUPPORTED_SECURITY', 'Unauthenticated SNMPv3 is disabled');
  if (v3.securityLevel === 'authNoPriv' && !options.allowAuthNoPriv) reject('SNMP_UNSUPPORTED_SECURITY', 'SNMPv3 authNoPriv is disabled');
  if (v3.securityLevel !== 'noAuthNoPriv') {
    if (!v3.authProtocol || !v3.authSecret || v3.authSecret.length < options.minSecretLength) reject('SNMP_UNSUPPORTED_SECURITY', 'SNMPv3 authentication material is incomplete');
    if (!options.allowLegacyAlgorithms && v3.authProtocol !== 'SHA') reject('SNMP_UNSUPPORTED_SECURITY', 'Legacy SNMP authentication is disabled');
  }
  if (v3.securityLevel === 'authPriv') {
    if (!v3.privacyProtocol || !v3.privacySecret || v3.privacySecret.length < options.minSecretLength) reject('SNMP_UNSUPPORTED_SECURITY', 'SNMPv3 privacy material is incomplete');
    if (!options.allowLegacyAlgorithms && v3.privacyProtocol !== 'AES') reject('SNMP_UNSUPPORTED_SECURITY', 'Legacy SNMP privacy is disabled');
  }
}

function validateOids(oids: string[], roots: string[]): void {
  if (!Array.isArray(oids) || !oids.length || oids.length > 64 || oids.some((o) => !isOid(o))) throw new SnmpClientError('SNMP_OID_DENIED', 'SNMP OID list is invalid');
  if (oids.some((o) => !roots.some((r) => o === r || o.startsWith(`${r}.`)))) throw new SnmpClientError('SNMP_OID_DENIED', 'SNMP OID is outside the read allowlist');
}

export class SnmpClient {
  private readonly options: Required<Pick<SnmpClientOptions, 'allowedOidRoots' | 'maxResponseBytes' | 'minSecretLength' | 'allowAuthNoPriv' | 'allowNoAuthNoPriv' | 'allowLegacyAlgorithms'>>;

  constructor(private readonly factory: SnmpSessionFactory = createNetSnmpSessionFactory(), options: SnmpClientOptions = {}) {
    const roots = options.allowedOidRoots ?? DEFAULT_ROOTS;
    if (roots.some((r) => !isOid(r))) throw new Error('Invalid SNMP OID allowlist');
    this.options = {
      allowedOidRoots: [...roots], maxResponseBytes: options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
      minSecretLength: options.minSecretLength ?? DEFAULT_MIN_SECRET_LENGTH, allowAuthNoPriv: options.allowAuthNoPriv ?? false,
      allowNoAuthNoPriv: options.allowNoAuthNoPriv ?? false, allowLegacyAlgorithms: options.allowLegacyAlgorithms ?? false,
    };
    if (!inRange(this.options.maxResponseBytes, 1, 1_048_576)) throw new Error('Invalid SNMP response limit');
  }

  async get(config: SnmpConfig, oids: string[]): Promise<SnmpVarbind[]> {
    validateConfig(config, this.options);
    validateOids(oids, this.options.allowedOidRoots);
    return this.withSession(config, async (active) => {
      const value = await active.get(oids);
      if (!Array.isArray(value)) throw new SnmpClientError('SNMP_RESPONSE_INVALID', 'SNMP response is not a varbind array');
      if (responseBytes(value) > this.options.maxResponseBytes) throw new SnmpClientError('SNMP_RESPONSE_LIMIT', 'SNMP response exceeded the configured size limit');
      return value.map((raw: any) => {
        if (!raw || typeof raw !== 'object' || !isOid(raw.oid) || !('value' in raw)) throw new SnmpClientError('SNMP_RESPONSE_INVALID', 'SNMP response contains a malformed varbind');
        return { oid: raw.oid, type: raw.type, value: raw.value };
      });
    });
  }

  async table(config: SnmpConfig, rootOid: string): Promise<SnmpTableRow[]> {
    validateConfig(config, this.options);
    validateOids([rootOid], this.options.allowedOidRoots);
    return this.withSession(config, async (active) => {
      const result = await active.table(rootOid, config.maxRepetitions ?? DEFAULT_MAX_REPETITIONS);
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw new SnmpClientError('SNMP_RESPONSE_INVALID', 'SNMP table response is malformed');
      if (responseBytes(result) > this.options.maxResponseBytes) throw new SnmpClientError('SNMP_RESPONSE_LIMIT', 'SNMP table response exceeded the configured size limit');
      return Object.entries(result as Record<string, unknown>).map(([index, values]) => {
        if (!values || typeof values !== 'object' || Array.isArray(values)) throw new SnmpClientError('SNMP_RESPONSE_INVALID', 'SNMP table row is malformed');
        return { index, values: values as Record<string, unknown> };
      });
    });
  }

  private async withSession<T>(config: SnmpConfig, operation: (session: SnmpSession) => Promise<T>): Promise<T> {
    const signal = config.signal;
    if (signal?.aborted) throw new SnmpClientError('SNMP_TIMEOUT', 'SNMP request aborted');
    let active: SnmpSession | null = null, closed = false, onAbort: (() => void) | undefined;
    const closeActive = async () => { if (!active || closed) return; closed = true; try { await active.close(); } catch { /* best effort */ } };
    try {
      active = await this.factory(config);
      if (!active || typeof active.get !== 'function' || typeof active.table !== 'function' || typeof active.close !== 'function') {
        throw new SnmpClientError('SNMP_UNAVAILABLE', 'SNMP session factory returned an invalid session');
      }
      if (signal?.aborted) { await closeActive(); throw new SnmpClientError('SNMP_TIMEOUT', 'SNMP request aborted'); }
      const opPromise = operation(active);
      if (!signal) return await opPromise;
      opPromise.catch(() => undefined);
      return await Promise.race([
        opPromise,
        new Promise<never>((_, reject) => {
          onAbort = () => { void closeActive(); reject(new SnmpClientError('SNMP_TIMEOUT', 'SNMP request aborted')); };
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } catch (error) { throw normalizeError(error); }
    finally { if (signal && onAbort) signal.removeEventListener('abort', onAbort); await closeActive(); }
  }
}

function wrapNetSnmpSession(raw: netSnmp.Session): SnmpSession {
  raw.on('error', (error: Error) => {
    const cancel = (raw as unknown as { cancelRequests?: (err: Error) => void }).cancelRequests;
    if (typeof cancel === 'function') { try { cancel.call(raw, error); } catch { /* ignore */ } }
  });
  let closed = false;
  return {
    get: (oids) => new Promise((res, rej) => raw.get(oids, (e, v) => (e ? rej(e) : res(v)))),
    table: (rootOid, maxRep) => new Promise((res, rej) => raw.table(rootOid, maxRep, (e, t) => (e ? rej(e) : res(t)))),
    close: () => { if (!closed) { closed = true; raw.close(); } },
  };
}

export function createNetSnmpSessionFactory(): SnmpSessionFactory {
  return (config) => {
    try {
      const common = { port: config.port, timeout: config.timeoutMs ?? DEFAULT_TIMEOUT_MS, retries: config.retries ?? DEFAULT_RETRIES, transport: isIP(config.host) === 6 ? 'udp6' as const : 'udp4' as const };
      if (config.version === 2) return wrapNetSnmpSession(netSnmp.createSession(config.host, config.community, { ...common, version: netSnmp.Version2c }));
      const user: netSnmp.User = {
        name: config.username, level: SECURITY_LEVELS[config.securityLevel],
        authProtocol: config.authProtocol ? (config.authProtocol === 'SHA' ? netSnmp.AuthProtocols.sha : netSnmp.AuthProtocols.md5) : undefined,
        authKey: config.authSecret,
        privProtocol: config.privacyProtocol ? (config.privacyProtocol === 'AES' ? netSnmp.PrivProtocols.aes : netSnmp.PrivProtocols.des) : undefined,
        privKey: config.privacySecret,
      };
      return wrapNetSnmpSession(netSnmp.createV3Session(config.host, user, { ...common, version: netSnmp.Version3 }));
    } catch (error) { throw new SnmpClientError('SNMP_UNAVAILABLE', 'Unable to create SNMP session', { cause: error }); }
  };
}

export { SNMP_ERROR_CODES };
