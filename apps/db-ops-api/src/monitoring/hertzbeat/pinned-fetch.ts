import { promises as dns, type LookupAddress, type LookupOptions } from 'node:dns';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import {
  Agent,
  buildConnector,
  fetch as undiciFetch,
  type RequestInit as UndiciRequestInit,
} from 'undici';
import { readApiProbe } from '../../config/api-listen.js';
import { withTimeout } from '../../promise-timeout.js';
import { readOrigin } from './transport.js';

export const HERTZBEAT_DNS_TIMEOUT_MS = 5_000;

const DENIED_METADATA_EXACT = new Set([
  'metadata',
  'metadata.goog',
  'metadata.google.internal',
  'instance-data',
  'instance-data.ec2.internal',
]);

const DENIED_METADATA_SUFFIXES = [
  '.metadata.goog',
  '.metadata.google.internal',
  '.instance-data',
  '.instance-data.ec2.internal',
] as const;

const ALWAYS_DENIED_CIDRS = [
  '64:ff9b::/96', '2002::/16',
  '0.0.0.0/8', '100.100.100.200/32', '168.63.129.16/32', '169.254.0.0/16',
  '192.0.0.192/32', '224.0.0.0/4', '240.0.0.0/4',
  '::/128', 'fe80::/10', 'ff00::/8', 'fd00:ec2::254/128',
] as const;

const LOOPBACK_CIDRS = ['127.0.0.0/8', '::1/128'] as const;

const MAX_CAUSE_DEPTH = 8;
const MAX_CONNECTOR_CACHE_SIZE = 16;

export type HertzBeatOriginPolicyErrorCode =
  | 'HERTZBEAT_ORIGIN_INVALID'
  | 'HERTZBEAT_ORIGIN_DENIED'
  | 'HERTZBEAT_ORIGIN_DNS_FAILED';

export class HertzBeatOriginPolicyError extends Error {
  constructor(readonly code: HertzBeatOriginPolicyErrorCode) {
    super(code);
    this.name = 'HertzBeatOriginPolicyError';
  }
}

export type OriginDnsLookup = (hostname: string) => Promise<Array<{ address: string; family?: number }>>;

export interface ParsedHertzBeatOrigin {
  origin: string;
  protocol: 'http:' | 'https:';
  hostname: string;
  canonicalHost: string;
  port: number;
  localhostName: boolean;
}

export interface ValidatedHertzBeatAddress {
  address: string;
  family: 4 | 6;
}

export interface HertzBeatLookupOptions {
  port: number;
  env?: NodeJS.ProcessEnv;
  envProvider?: () => NodeJS.ProcessEnv;
  selfPorts?: readonly number[];
  lookup?: OriginDnsLookup;
  dnsTimeoutMs?: number;
}

export interface HertzBeatPinnedConnectOptions {
  autoSelectFamily?: boolean;
  autoSelectFamilyAttemptTimeout?: number;
  timeout?: number;
  ca?: string | Buffer | ReadonlyArray<string | Buffer>;
}

export interface CreateHertzBeatPinnedFetchOptions {
  /** Optional bare origin to pin outbound requests to; any mismatch fails closed. */
  origin?: string;
  env?: NodeJS.ProcessEnv;
  envProvider?: () => NodeJS.ProcessEnv;
  lookup?: OriginDnsLookup;
  selfPorts?: readonly number[];
  dnsTimeoutMs?: number;
  connect?: HertzBeatPinnedConnectOptions;
  keepAliveTimeout?: number;
  keepAliveMaxTimeout?: number;
}

export interface HertzBeatPinnedFetchHandle {
  readonly fetch: typeof fetch;
  readonly dispatcher: Agent;
  close(): Promise<void>;
  destroy(error?: Error | null): Promise<void>;
}

function addCidr(list: BlockList, cidr: string): void {
  const slash = cidr.lastIndexOf('/');
  const address = cidr.slice(0, slash);
  const prefix = Number(cidr.slice(slash + 1));
  list.addSubnet(address, prefix, isIP(address) === 4 ? 'ipv4' : 'ipv6');
}

const deniedBlockList = new BlockList();
for (const cidr of ALWAYS_DENIED_CIDRS) addCidr(deniedBlockList, cidr);

const loopbackBlockList = new BlockList();
for (const cidr of LOOPBACK_CIDRS) addCidr(loopbackBlockList, cidr);

export function unbracketHostname(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

export function isDeniedMetadataHost(canonicalHost: string): boolean {
  if (DENIED_METADATA_EXACT.has(canonicalHost)) return true;
  return DENIED_METADATA_SUFFIXES.some((suffix) => canonicalHost.endsWith(suffix));
}

export function isLocalhostHost(canonicalHost: string): boolean {
  return canonicalHost === 'localhost' || canonicalHost.endsWith('.localhost');
}

export function isIpv4MappedAddress(address: string): boolean {
  if (!address.includes(':')) return false;
  const lower = address.toLowerCase();
  if (lower.startsWith('::ffff:')) return true;
  const parts = lower.split('::');
  if (parts.length > 2) return false;
  const left = parts[0] ? parts[0].split(':').filter(Boolean) : [];
  const right = parts[1] ? parts[1].split(':').filter(Boolean) : [];
  const expanded: number[] = [];
  for (const group of [...left, ...right]) {
    if (group.includes('.')) {
      const octets = group.split('.').map(Number);
      if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return false;
      expanded.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/.test(group)) return false;
    expanded.push(Number.parseInt(group, 16));
  }
  const missing = 8 - expanded.length;
  if (missing < 0 || (parts.length === 1 && missing !== 0)) return false;
  const normalized = parts.length === 2
    ? [...expanded.slice(0, left.length), ...Array<number>(missing).fill(0), ...expanded.slice(left.length)]
    : expanded;
  return normalized.length === 8 && normalized.slice(0, 5).every((g) => g === 0) && normalized[5] === 0xffff;
}

export function collectSelfPorts(env: NodeJS.ProcessEnv, override?: readonly number[]): Set<number> {
  const ports = new Set<number>();
  if (override) {
    for (const port of override) {
      if (Number.isInteger(port) && port > 0 && port <= 65535) ports.add(port);
    }
    return ports;
  }
  const apiPort = readApiProbe(env).port;
  if (apiPort && apiPort > 0) ports.add(apiPort);
  const wsPort = Number(env.AGENT_WS_PORT || '28888');
  if (Number.isInteger(wsPort) && wsPort > 0 && wsPort <= 65535) ports.add(wsPort);
  return ports;
}

export function parseHertzBeatOrigin(raw: unknown): ParsedHertzBeatOrigin {
  if (typeof raw !== 'string') throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
  const trimmed = raw.trim();
  if (!trimmed || /[\s@]/u.test(trimmed)) throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
  const origin = readOrigin(trimmed, false);
  if (!origin) throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
  const parsed = new URL(origin);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
  }
  if (parsed.username || parsed.password) throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
  const hostname = unbracketHostname(parsed.hostname.toLowerCase());
  const canonicalHost = hostname.replace(/\.+$/u, '');
  if (!canonicalHost || hostname.length > 253) throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
  if (isDeniedMetadataHost(canonicalHost)) {
    throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DENIED');
  }
  const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
  }
  return {
    origin,
    protocol: parsed.protocol,
    hostname,
    canonicalHost,
    port,
    localhostName: isLocalhostHost(canonicalHost),
  };
}

/**
 * Validates every resolved IP address for a HertzBeat apiOrigin target.
 * Fail-closed across the entire address set: mixing even one denied address
 * rejects the whole resolution to prevent multi-A/AAAA bypasses.
 */
export function validateResolvedHertzBeatAddresses(
  addresses: readonly { address?: unknown }[],
  context: { canonicalHost: string; port: number; selfPorts: ReadonlySet<number> },
): ValidatedHertzBeatAddress[] {
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DNS_FAILED');
  }
  const localhostName = isLocalhostHost(context.canonicalHost);
  const validated: ValidatedHertzBeatAddress[] = [];
  for (const entry of addresses) {
    const address = entry?.address;
    if (typeof address !== 'string' || isIpv4MappedAddress(address)) {
      throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DENIED');
    }
    const version = isIP(address);
    if (version !== 4 && version !== 6) {
      throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DENIED');
    }
    const family = version === 4 ? 'ipv4' : 'ipv6';
    if (deniedBlockList.check(address, family)) {
      throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DENIED');
    }
    if ((localhostName || loopbackBlockList.check(address, family)) && context.selfPorts.has(context.port)) {
      throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DENIED');
    }
    validated.push({ address, family: version });
  }
  return validated;
}

export async function resolveAndValidateHertzBeatHost(
  hostname: string,
  options: {
    port: number;
    env?: NodeJS.ProcessEnv;
    selfPorts?: readonly number[];
    lookup?: OriginDnsLookup;
    dnsTimeoutMs?: number;
  },
): Promise<ValidatedHertzBeatAddress[]> {
  if (typeof hostname !== 'string' || !hostname || /\s/u.test(hostname)) {
    throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
  }
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
  }
  const normalized = unbracketHostname(hostname.toLowerCase());
  const canonicalHost = normalized.replace(/\.+$/u, '');
  if (!canonicalHost || normalized.length > 253) {
    throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
  }
  if (isDeniedMetadataHost(canonicalHost)) {
    throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DENIED');
  }
  const selfPorts = collectSelfPorts(options.env ?? process.env, options.selfPorts);
  if (isLocalhostHost(canonicalHost) && selfPorts.has(options.port)) {
    throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DENIED');
  }
  if (isIP(normalized) !== 0) {
    return validateResolvedHertzBeatAddresses([{ address: normalized }], {
      canonicalHost,
      port: options.port,
      selfPorts,
    });
  }
  const lookup = options.lookup ?? ((host) => dns.lookup(host, { all: true, verbatim: true }));
  const dnsTimeoutMs = options.dnsTimeoutMs ?? HERTZBEAT_DNS_TIMEOUT_MS;
  const addresses = await withTimeout(
    Promise.resolve().then(() => lookup(normalized)),
    dnsTimeoutMs,
    'HERTZBEAT_ORIGIN_DNS_FAILED',
  ).catch(() => {
    throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DNS_FAILED');
  });
  return validateResolvedHertzBeatAddresses(addresses, {
    canonicalHost,
    port: options.port,
    selfPorts,
  });
}

export function findHertzBeatOriginPolicyError(error: unknown): HertzBeatOriginPolicyError | null {
  let current: unknown = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current && typeof current === 'object'; depth++) {
    if (seen.has(current)) break;
    seen.add(current);
    if (current instanceof HertzBeatOriginPolicyError) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/**
 * Builds a Node `net.LookupFunction` that performs bounded DNS resolution, validates every
 * returned IP via the shared HertzBeat apiOrigin policy, and supports both `{ all: true }`
 * (used by Node autoSelectFamily / Happy Eyeballs) and single-address callback signatures.
 */
export function createHertzBeatLookup(options: HertzBeatLookupOptions): LookupFunction {
  return (hostname, lookupOptions, callback) => {
    let cb: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;
    let rawOpts: number | LookupOptions | undefined;
    if (typeof lookupOptions === 'function') {
      cb = lookupOptions as unknown as typeof cb;
      rawOpts = undefined;
    } else {
      cb = callback;
      rawOpts = lookupOptions;
    }

    const wantAll = typeof rawOpts === 'object' && rawOpts !== null && rawOpts.all === true;
    const requestedFamily = typeof rawOpts === 'number'
      ? (rawOpts === 4 || rawOpts === 6 ? rawOpts : 0)
      : (rawOpts && typeof rawOpts === 'object' && (rawOpts.family === 4 || rawOpts.family === 6)
        ? rawOpts.family
        : 0);

    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      const err = error instanceof Error
        ? (error as NodeJS.ErrnoException)
        : new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DNS_FAILED');
      if (wantAll) {
        cb(err, []);
      } else {
        cb(err, '', 0);
      }
    };

    const env = options.envProvider ? options.envProvider() : (options.env ?? process.env);
    void resolveAndValidateHertzBeatHost(hostname, {
      port: options.port,
      env,
      selfPorts: options.selfPorts,
      lookup: options.lookup,
      dnsTimeoutMs: options.dnsTimeoutMs,
    }).then(
      (validated) => {
        if (settled) return;
        const filtered = requestedFamily !== 0
          ? validated.filter((entry) => entry.family === requestedFamily)
          : validated;
        if (filtered.length === 0) {
          fail(new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DNS_FAILED'));
          return;
        }
        settled = true;
        if (wantAll) {
          cb(null, filtered.map((entry) => ({ address: entry.address, family: entry.family })));
        } else {
          cb(null, filtered[0].address, filtered[0].family);
        }
      },
      fail,
    );
  };
}

function hasRawAuthorityUserinfo(rawUrl: string): boolean {
  const schemeEnd = rawUrl.indexOf('://');
  if (schemeEnd === -1) return false;
  const rest = rawUrl.slice(schemeEnd + 3);
  const authorityEnd = rest.search(/[/?#]/u);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  return authority.includes('@');
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

async function normalizeFetchInput(
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
): Promise<{ url: URL; rawUrl: string; init: UndiciRequestInit }> {
  if (typeof input === 'string') {
    if (hasControlChar(input)) {
      throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
    }
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
    }
    return { url, rawUrl: input, init: { ...(init as UndiciRequestInit | undefined) } };
  }
  if (input instanceof URL) {
    return { url: input, rawUrl: input.href, init: { ...(init as UndiciRequestInit | undefined) } };
  }
  if (input && typeof input === 'object' && 'url' in input) {
    let url: URL;
    try {
      url = new URL(input.url);
    } catch {
      throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
    }
    const mergedHeaders = new Headers(input.headers);
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        mergedHeaders.set(key, value);
      });
    }
    const method = init?.method ?? input.method;
    let body = (init as UndiciRequestInit | undefined)?.body;
    if (body === undefined && input.body !== null && method !== 'GET' && method !== 'HEAD') {
      body = await input.arrayBuffer();
    }
    return {
      url,
      rawUrl: input.url,
      init: {
        ...(init as UndiciRequestInit | undefined),
        method,
        headers: [...mergedHeaders.entries()],
        signal: init?.signal !== undefined ? init.signal : input.signal,
        ...(body !== undefined ? { body } : {}),
      },
    };
  }
  throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
}

/**
 * Creates a `typeof fetch`-compatible function backed by a dedicated `undici.Agent` that pins
 * every TCP/TLS connection to validated IP addresses, retains the original hostname for HTTP
 * `Host` and HTTPS TLS SNI / certificate verification, blocks HTTP redirects, and exposes
 * deterministic `close()` / `destroy()` lifecycle management.
 */
export function createHertzBeatPinnedFetch(
  options: CreateHertzBeatPinnedFetchOptions = {},
): HertzBeatPinnedFetchHandle {
  let pinnedOrigin: ParsedHertzBeatOrigin | null = null;
  let pinnedOriginError: HertzBeatOriginPolicyError | null = null;

  if (options.origin !== undefined) {
    try {
      pinnedOrigin = parseHertzBeatOrigin(options.origin);
    } catch (error) {
      pinnedOriginError = error instanceof HertzBeatOriginPolicyError
        ? error
        : new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
    }
  }

  const connectorsByPort = new Map<number, buildConnector.connector>();
  const resolveEnv = () => (options.envProvider ? options.envProvider() : (options.env ?? process.env));

  const getConnectorForPort = (port: number): buildConnector.connector => {
    let connector = connectorsByPort.get(port);
    if (!connector) {
      const lookup = createHertzBeatLookup({
        port,
        env: options.env,
        envProvider: options.envProvider,
        selfPorts: options.selfPorts,
        lookup: options.lookup,
        dnsTimeoutMs: options.dnsTimeoutMs,
      });
      const connectorOptions: buildConnector.BuildOptions = {
        ...(options.connect?.timeout !== undefined ? { timeout: options.connect.timeout } : {}),
        ...(options.connect?.autoSelectFamily !== undefined
          ? { autoSelectFamily: options.connect.autoSelectFamily }
          : {}),
        ...(options.connect?.autoSelectFamilyAttemptTimeout !== undefined
          ? { autoSelectFamilyAttemptTimeout: options.connect.autoSelectFamilyAttemptTimeout }
          : {}),
        ...(options.connect?.ca !== undefined
          ? { ca: options.connect.ca as string | Buffer | Array<string | Buffer> }
          : {}),
        rejectUnauthorized: true,
        lookup,
      };
      connector = buildConnector(connectorOptions);
      if (connectorsByPort.size >= MAX_CONNECTOR_CACHE_SIZE) connectorsByPort.clear();
      connectorsByPort.set(port, connector);
    }
    return connector;
  };

  const validateEndpointBeforeConnect = (
    protocol: string,
    rawHostname: string,
    rawPort: string,
  ): { port: number; canonicalHost: string } => {
    if (pinnedOriginError) throw pinnedOriginError;
    if (protocol !== 'http:' && protocol !== 'https:') {
      throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
    }
    const normalized = unbracketHostname(rawHostname.toLowerCase());
    const canonicalHost = normalized.replace(/\.+$/u, '');
    if (!canonicalHost || normalized.length > 253 || /\s/u.test(normalized)) {
      throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
    }
    const port = rawPort ? Number(rawPort) : (protocol === 'https:' ? 443 : 80);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
    }
    if (pinnedOrigin) {
      if (
        protocol !== pinnedOrigin.protocol
        || normalized !== pinnedOrigin.hostname
        || port !== pinnedOrigin.port
      ) {
        throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DENIED');
      }
    }
    if (isDeniedMetadataHost(canonicalHost)) {
      throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DENIED');
    }
    const selfPorts = collectSelfPorts(resolveEnv(), options.selfPorts);
    if (isLocalhostHost(canonicalHost) && selfPorts.has(port)) {
      throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DENIED');
    }
    // Node's net.connect / tls.connect skips `lookup` for IP literals; validate them explicitly here.
    if (isIP(normalized) !== 0) {
      validateResolvedHertzBeatAddresses([{ address: normalized }], {
        canonicalHost,
        port,
        selfPorts,
      });
    }
    return { port, canonicalHost };
  };

  const pinnedConnector: buildConnector.connector = (connectOpts, callback) => {
    let port: number;
    try {
      const checked = validateEndpointBeforeConnect(
        connectOpts.protocol,
        typeof connectOpts.hostname === 'string' ? connectOpts.hostname : '',
        connectOpts.port ?? '',
      );
      port = checked.port;
    } catch (error) {
      callback(
        error instanceof Error ? error : new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DENIED'),
        null,
      );
      return;
    }
    getConnectorForPort(port)(connectOpts, callback);
  };

  const dispatcher = new Agent({
    maxRedirections: 0,
    ...(options.keepAliveTimeout !== undefined ? { keepAliveTimeout: options.keepAliveTimeout } : {}),
    ...(options.keepAliveMaxTimeout !== undefined ? { keepAliveMaxTimeout: options.keepAliveMaxTimeout } : {}),
    connect: pinnedConnector,
  });

  const pinnedFetch: typeof fetch = async (input, init) => {
    if (pinnedOriginError) throw pinnedOriginError;
    const { url, rawUrl, init: normalizedInit } = await normalizeFetchInput(input, init);
    if (url.username || url.password || hasRawAuthorityUserinfo(rawUrl)) {
      throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
    }
    validateEndpointBeforeConnect(url.protocol, url.hostname, url.port);
    return await undiciFetch(url, {
      ...normalizedInit,
      redirect: 'error',
      dispatcher,
    }) as unknown as Response;
  };

  let closePromise: Promise<void> | null = null;
  let destroyPromise: Promise<void> | null = null;

  return {
    fetch: pinnedFetch,
    dispatcher,
    close(): Promise<void> {
      if (destroyPromise) return destroyPromise;
      if (!closePromise) {
        closePromise = dispatcher.close().finally(() => {
          connectorsByPort.clear();
        });
      }
      return closePromise;
    },
    destroy(error?: Error | null): Promise<void> {
      if (!destroyPromise) {
        destroyPromise = dispatcher.destroy(error ?? null).finally(() => {
          connectorsByPort.clear();
        });
      }
      return destroyPromise;
    },
  };
}
