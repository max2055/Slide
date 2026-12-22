import { isIP } from 'node:net';
import * as netSnmp from 'net-snmp';

import {
  SNMP_ERROR_CODES,
  type SnmpAuthProtocol,
  type SnmpErrorCode,
  type SnmpPrivacyProtocol,
  type SnmpSecurityLevel,
  type SnmpConfig,
  type SnmpV2Config,
  type SnmpTableRow,
  type SnmpV3Config,
  type SnmpVarbind,
} from './snmp-types.js';

export interface SnmpSession {
  get(oids: string[]): Promise<unknown>;
  table(rootOid: string, maxRepetitions: number): Promise<unknown>;
  close(): void | Promise<void>;
}

export type SnmpSessionFactory = (config: SnmpConfig) => SnmpSession | Promise<SnmpSession>;

export interface SnmpClientOptions {
  allowedOidRoots?: string[];
  maxResponseBytes?: number;
  minSecretLength?: number;
  allowAuthNoPriv?: boolean;
  allowNoAuthNoPriv?: boolean;
  allowLegacyAlgorithms?: boolean;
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
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_MIN_SECRET_LENGTH = 8;
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_RETRIES = 1;
const DEFAULT_MAX_REPETITIONS = 25;

function isOid(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && OID_PATTERN.test(value);
}

function isOidUnderRoot(oid: string, root: string): boolean {
  return oid === root || oid.startsWith(`${root}.`);
}

function mapSecurityLevel(level: SnmpSecurityLevel): netSnmp.SecurityLevel {
  switch (level) {
    case 'authPriv': return netSnmp.SecurityLevel.authPriv;
    case 'authNoPriv': return netSnmp.SecurityLevel.authNoPriv;
    case 'noAuthNoPriv': return netSnmp.SecurityLevel.noAuthNoPriv;
  }
}

function mapAuthProtocol(protocol: SnmpAuthProtocol): netSnmp.AuthProtocols {
  return protocol === 'SHA' ? netSnmp.AuthProtocols.sha : netSnmp.AuthProtocols.md5;
}

function mapPrivacyProtocol(protocol: SnmpPrivacyProtocol): netSnmp.PrivProtocols {
  return protocol === 'AES' ? netSnmp.PrivProtocols.aes : netSnmp.PrivProtocols.des;
}

function normalizeError(error: unknown): SnmpClientError {
  if (error instanceof SnmpClientError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const lower = message.toLowerCase();
  if (lower.includes('timeout') || lower.includes('timed out')) {
    return new SnmpClientError('SNMP_TIMEOUT', 'SNMP request timed out', { cause: error });
  }
  if (lower.includes('auth') || lower.includes('usm') || lower.includes('security') || /\bnoaccess\b/.test(lower)) {
    return new SnmpClientError('SNMP_AUTH_FAILED', 'SNMP authentication failed', { cause: error });
  }
  return new SnmpClientError('SNMP_RESPONSE_INVALID', 'Invalid SNMP response', { cause: error });
}

function responseBytes(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function validateVarbinds(value: unknown, maxResponseBytes: number): SnmpVarbind[] {
  if (!Array.isArray(value)) {
    throw new SnmpClientError('SNMP_RESPONSE_INVALID', 'SNMP response is not a varbind array');
  }
  if (responseBytes(value) > maxResponseBytes) {
    throw new SnmpClientError('SNMP_RESPONSE_LIMIT', 'SNMP response exceeded the configured size limit');
  }
  const varbinds: SnmpVarbind[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || !isOid((raw as any).oid) || !('value' in raw)) {
      throw new SnmpClientError('SNMP_RESPONSE_INVALID', 'SNMP response contains a malformed varbind');
    }
    varbinds.push({ oid: (raw as any).oid, type: (raw as any).type, value: (raw as any).value });
  }
  return varbinds;
}

function validateConfig(config: SnmpConfig, options: Required<Pick<SnmpClientOptions, 'minSecretLength' | 'allowAuthNoPriv' | 'allowNoAuthNoPriv' | 'allowLegacyAlgorithms'>>): void {
  if (!config || (config as any).version !== undefined && (config as any).version !== 2 && (config as any).version !== 3) {
    throw new SnmpClientError('SNMP_UNSUPPORTED_SECURITY', 'SNMP version is unsupported');
  }
  if (typeof config.host !== 'string' || !config.host.trim() || /[\u0000-\u001f\u007f]/.test(config.host)) {
    throw new SnmpClientError('SNMP_TARGET_DENIED', 'SNMP target host is invalid');
  }
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65_535) {
    throw new SnmpClientError('SNMP_TARGET_DENIED', 'SNMP target port is invalid');
  }
  if (config.timeoutMs !== undefined && (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 250 || config.timeoutMs > 30_000)) {
    throw new SnmpClientError('SNMP_UNSUPPORTED_SECURITY', 'SNMP timeout is outside the permitted range');
  }
  if (config.retries !== undefined && (!Number.isInteger(config.retries) || config.retries < 0 || config.retries > 3)) {
    throw new SnmpClientError('SNMP_UNSUPPORTED_SECURITY', 'SNMP retries are outside the permitted range');
  }
  if (config.maxRepetitions !== undefined && (!Number.isInteger(config.maxRepetitions) || config.maxRepetitions < 1 || config.maxRepetitions > 50)) {
    throw new SnmpClientError('SNMP_UNSUPPORTED_SECURITY', 'SNMP max repetitions are outside the permitted range');
  }
  if ((config as any).version === 2) {
    const community = (config as SnmpV2Config).community;
    if (typeof community !== 'string' || community.length === 0 || community.length > 512 || /[\u0000-\u001f\u007f]/.test(community)) {
      throw new SnmpClientError('SNMP_UNSUPPORTED_SECURITY', 'SNMPv2c community is invalid');
    }
    return;
  }
  const v3 = config as SnmpV3Config;
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(v3.username)) {
    throw new SnmpClientError('SNMP_UNSUPPORTED_SECURITY', 'SNMPv3 username is invalid');
  }
  if (!['authPriv', 'authNoPriv', 'noAuthNoPriv'].includes(v3.securityLevel)) {
    throw new SnmpClientError('SNMP_UNSUPPORTED_SECURITY', 'SNMPv3 security level is unsupported');
  }
  if (v3.securityLevel === 'noAuthNoPriv' && !options.allowNoAuthNoPriv) {
    throw new SnmpClientError('SNMP_UNSUPPORTED_SECURITY', 'Unauthenticated SNMPv3 is disabled');
  }
  if (v3.securityLevel === 'authNoPriv' && !options.allowAuthNoPriv) {
    throw new SnmpClientError('SNMP_UNSUPPORTED_SECURITY', 'SNMPv3 authNoPriv is disabled');
  }
  if (v3.securityLevel !== 'noAuthNoPriv') {
    if (!v3.authProtocol || !v3.authSecret || v3.authSecret.length < options.minSecretLength) {
      throw new SnmpClientError('SNMP_UNSUPPORTED_SECURITY', 'SNMPv3 authentication material is incomplete');
    }
    if (!options.allowLegacyAlgorithms && v3.authProtocol !== 'SHA') {
      throw new SnmpClientError('SNMP_UNSUPPORTED_SECURITY', 'Legacy SNMP authentication is disabled');
    }
  }
  if (v3.securityLevel === 'authPriv') {
    if (!v3.privacyProtocol || !v3.privacySecret || v3.privacySecret.length < options.minSecretLength) {
      throw new SnmpClientError('SNMP_UNSUPPORTED_SECURITY', 'SNMPv3 privacy material is incomplete');
    }
    if (!options.allowLegacyAlgorithms && v3.privacyProtocol !== 'AES') {
      throw new SnmpClientError('SNMP_UNSUPPORTED_SECURITY', 'Legacy SNMP privacy is disabled');
    }
  }
}

function validateOids(oids: string[], roots: string[]): void {
  if (!Array.isArray(oids) || oids.length === 0 || oids.length > 64 || oids.some((oid) => !isOid(oid))) {
    throw new SnmpClientError('SNMP_OID_DENIED', 'SNMP OID list is invalid');
  }
  if (oids.some((oid) => !roots.some((root) => isOidUnderRoot(oid, root)))) {
    throw new SnmpClientError('SNMP_OID_DENIED', 'SNMP OID is outside the read allowlist');
  }
}

export class SnmpClient {
  private readonly options: Required<Pick<SnmpClientOptions, 'allowedOidRoots' | 'maxResponseBytes' | 'minSecretLength' | 'allowAuthNoPriv' | 'allowNoAuthNoPriv' | 'allowLegacyAlgorithms'>>;

  constructor(
    private readonly factory: SnmpSessionFactory = createNetSnmpSessionFactory(),
    options: SnmpClientOptions = {},
  ) {
    const roots = options.allowedOidRoots ?? DEFAULT_ROOTS;
    if (roots.some((root) => !isOid(root))) {
      throw new Error('Invalid SNMP OID allowlist');
    }
    this.options = {
      allowedOidRoots: [...roots],
      maxResponseBytes: options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
      minSecretLength: options.minSecretLength ?? DEFAULT_MIN_SECRET_LENGTH,
      allowAuthNoPriv: options.allowAuthNoPriv ?? false,
      allowNoAuthNoPriv: options.allowNoAuthNoPriv ?? false,
      allowLegacyAlgorithms: options.allowLegacyAlgorithms ?? false,
    };
    if (!Number.isInteger(this.options.maxResponseBytes) || this.options.maxResponseBytes < 1 || this.options.maxResponseBytes > 1_048_576) {
      throw new Error('Invalid SNMP response limit');
    }
  }

  async get(config: SnmpConfig, oids: string[]): Promise<SnmpVarbind[]> {
    validateConfig(config, this.options);
    validateOids(oids, this.options.allowedOidRoots);
    return this.withSession(config, async (active) => {
      const result = await active.get(oids);
      return validateVarbinds(result, this.options.maxResponseBytes);
    });
  }

  async table(config: SnmpConfig, rootOid: string): Promise<SnmpTableRow[]> {
    validateConfig(config, this.options);
    validateOids([rootOid], this.options.allowedOidRoots);
    const maxRepetitions = config.maxRepetitions ?? DEFAULT_MAX_REPETITIONS;
    return this.withSession(config, async (active) => {
      const result = await active.table(rootOid, maxRepetitions);
      if (!result || typeof result !== 'object' || Array.isArray(result)) {
        throw new SnmpClientError('SNMP_RESPONSE_INVALID', 'SNMP table response is malformed');
      }
      if (responseBytes(result) > this.options.maxResponseBytes) {
        throw new SnmpClientError('SNMP_RESPONSE_LIMIT', 'SNMP table response exceeded the configured size limit');
      }
      return Object.entries(result as Record<string, unknown>).map(([index, values]) => {
        if (!values || typeof values !== 'object' || Array.isArray(values)) {
          throw new SnmpClientError('SNMP_RESPONSE_INVALID', 'SNMP table row is malformed');
        }
        return { index, values: values as Record<string, unknown> };
      });
    });
  }

  private async withSession<T>(config: SnmpConfig, operation: (session: SnmpSession) => Promise<T>): Promise<T> {
    const signal = config.signal;
    if (signal?.aborted) {
      throw new SnmpClientError('SNMP_TIMEOUT', 'SNMP request aborted');
    }
    let active: SnmpSession | null = null;
    let closed = false;
    const closeActive = async () => {
      if (!active || closed) return;
      closed = true;
      try { await active.close(); } catch { /* close is best effort after request completion */ }
    };
    let onAbort: (() => void) | undefined;
    try {
      active = await this.factory(config);
      if (!active || typeof active.get !== 'function' || typeof active.table !== 'function' || typeof active.close !== 'function') {
        throw new SnmpClientError('SNMP_UNAVAILABLE', 'SNMP session factory returned an invalid session');
      }
      if (signal?.aborted) {
        await closeActive();
        throw new SnmpClientError('SNMP_TIMEOUT', 'SNMP request aborted');
      }
      const opPromise = operation(active);
      if (!signal) return await opPromise;
      opPromise.catch(() => undefined);
      return await Promise.race([
        opPromise,
        new Promise<never>((_resolve, reject) => {
          onAbort = () => {
            void closeActive();
            reject(new SnmpClientError('SNMP_TIMEOUT', 'SNMP request aborted'));
          };
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } catch (error) {
      throw normalizeError(error);
    } finally {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      await closeActive();
    }
  }
}

function wrapNetSnmpSession(raw: netSnmp.Session): SnmpSession {
  // Attach error listener so malformed ASN.1 UDP packets never crash the process via unhandled EventEmitter 'error'.
  raw.on('error', (error: Error) => {
    const cancelable = raw as unknown as { cancelRequests?: (err: Error) => void };
    if (typeof cancelable.cancelRequests === 'function') {
      try { cancelable.cancelRequests(error); } catch { /* ignore */ }
    }
  });
  let closed = false;
  return {
    get: (oids: string[]) => new Promise((resolve, reject) => {
      raw.get(oids, (error, varbinds) => error ? reject(error) : resolve(varbinds));
    }),
    table: (rootOid: string, maxRepetitions: number) => new Promise((resolve, reject) => {
      raw.table(rootOid, maxRepetitions, (error, table) => error ? reject(error) : resolve(table));
    }),
    close: () => {
      if (closed) return;
      closed = true;
      raw.close();
    },
  };
}

/** Build the production session seam around net-snmp's callback API. */
export function createNetSnmpSessionFactory(): SnmpSessionFactory {
  return (config) => {
    try {
      const transport = isIP(config.host) === 6 ? 'udp6' : 'udp4';
      if (config.version === 2) {
        const raw = netSnmp.createSession(config.host, config.community, {
          version: netSnmp.Version2c,
          port: config.port,
          timeout: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          retries: config.retries ?? DEFAULT_RETRIES,
          transport,
        });
        return wrapNetSnmpSession(raw);
      }
      const user: netSnmp.User = {
        name: config.username,
        level: mapSecurityLevel(config.securityLevel),
        authProtocol: config.authProtocol ? mapAuthProtocol(config.authProtocol) : undefined,
        authKey: config.authSecret,
        privProtocol: config.privacyProtocol ? mapPrivacyProtocol(config.privacyProtocol) : undefined,
        privKey: config.privacySecret,
      };
      const raw = netSnmp.createV3Session(config.host, user, {
        version: netSnmp.Version3,
        port: config.port,
        timeout: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        retries: config.retries ?? DEFAULT_RETRIES,
        transport,
      });
      return wrapNetSnmpSession(raw);
    } catch (error) {
      throw new SnmpClientError('SNMP_UNAVAILABLE', 'Unable to create SNMP session', { cause: error });
    }
  };
}

export { SNMP_ERROR_CODES };
