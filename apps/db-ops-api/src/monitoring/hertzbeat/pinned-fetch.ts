import { promises as dns, type LookupAddress, type LookupOptions } from 'node:dns';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { Agent, buildConnector, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from 'undici';
import { readApiProbe } from '../../config/api-listen.js';
import { withTimeout } from '../../promise-timeout.js';
import { readOrigin } from './transport.js';

export const HERTZBEAT_DNS_TIMEOUT_MS = 5_000;
const DENIED_METADATA_EXACT = new Set(['metadata', 'metadata.goog', 'metadata.google.internal', 'instance-data', 'instance-data.ec2.internal']);
const DENIED_METADATA_SUFFIXES = ['.metadata.goog', '.metadata.google.internal', '.instance-data', '.instance-data.ec2.internal'] as const;
const ALWAYS_DENIED_CIDRS = [
  '64:ff9b::/96', '2002::/16', '0.0.0.0/8', '100.100.100.200/32', '168.63.129.16/32', '169.254.0.0/16',
  '192.0.0.192/32', '224.0.0.0/4', '240.0.0.0/4', '::/128', 'fe80::/10', 'ff00::/8', 'fd00:ec2::254/128',
] as const;
const LOOPBACK_CIDRS = ['127.0.0.0/8', '::1/128'] as const;
const MAX_CAUSE_DEPTH = 8, MAX_CONNECTOR_CACHE_SIZE = 16;

export type HertzBeatOriginPolicyErrorCode = 'HERTZBEAT_ORIGIN_INVALID' | 'HERTZBEAT_ORIGIN_DENIED' | 'HERTZBEAT_ORIGIN_DNS_FAILED';
export class HertzBeatOriginPolicyError extends Error {
  constructor(readonly code: HertzBeatOriginPolicyErrorCode) { super(code); this.name = 'HertzBeatOriginPolicyError'; }
}
export type OriginDnsLookup = (hostname: string) => Promise<Array<{ address: string; family?: number }>>;
export interface ParsedHertzBeatOrigin { origin: string; protocol: 'http:' | 'https:'; hostname: string; canonicalHost: string; port: number; localhostName: boolean; }
export interface ValidatedHertzBeatAddress { address: string; family: 4 | 6; }
export interface HertzBeatLookupOptions { port: number; env?: NodeJS.ProcessEnv; envProvider?: () => NodeJS.ProcessEnv; selfPorts?: readonly number[]; lookup?: OriginDnsLookup; dnsTimeoutMs?: number; }
export interface HertzBeatPinnedConnectOptions { autoSelectFamily?: boolean; autoSelectFamilyAttemptTimeout?: number; timeout?: number; ca?: string | Buffer | ReadonlyArray<string | Buffer>; }
export interface CreateHertzBeatPinnedFetchOptions {
  origin?: string; env?: NodeJS.ProcessEnv; envProvider?: () => NodeJS.ProcessEnv; lookup?: OriginDnsLookup;
  selfPorts?: readonly number[]; dnsTimeoutMs?: number; connect?: HertzBeatPinnedConnectOptions; keepAliveTimeout?: number; keepAliveMaxTimeout?: number;
}
export interface HertzBeatPinnedFetchHandle { readonly fetch: typeof fetch; readonly dispatcher: Agent; close(): Promise<void>; destroy(error?: Error | null): Promise<void>; }

const buildBlockList = (cidrs: readonly string[]) => {
  const list = new BlockList();
  for (const cidr of cidrs) {
    const slash = cidr.lastIndexOf('/'), address = cidr.slice(0, slash);
    list.addSubnet(address, Number(cidr.slice(slash + 1)), isIP(address) === 4 ? 'ipv4' : 'ipv6');
  }
  return list;
};
const deniedBlockList = buildBlockList(ALWAYS_DENIED_CIDRS);
const loopbackBlockList = buildBlockList(LOOPBACK_CIDRS);

export const unbracketHostname = (hostname: string): string => hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
export const isDeniedMetadataHost = (canonicalHost: string): boolean => DENIED_METADATA_EXACT.has(canonicalHost) || DENIED_METADATA_SUFFIXES.some((s) => canonicalHost.endsWith(s));
export const isLocalhostHost = (canonicalHost: string): boolean => canonicalHost === 'localhost' || canonicalHost.endsWith('.localhost');

export function isIpv4MappedAddress(address: string): boolean {
  if (!address.includes(':')) return false;
  const lower = address.toLowerCase();
  if (lower.startsWith('::ffff:')) return true;
  const parts = lower.split('::');
  if (parts.length > 2) return false;
  const left = parts[0] ? parts[0].split(':').filter(Boolean) : [], right = parts[1] ? parts[1].split(':').filter(Boolean) : [];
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
  const normalized = parts.length === 2 ? [...expanded.slice(0, left.length), ...Array<number>(missing).fill(0), ...expanded.slice(left.length)] : expanded;
  return normalized.length === 8 && normalized.slice(0, 5).every((g) => g === 0) && normalized[5] === 0xffff;
}

export function collectSelfPorts(env: NodeJS.ProcessEnv, override?: readonly number[]): Set<number> {
  const ports = new Set<number>();
  if (override) { for (const p of override) if (Number.isInteger(p) && p > 0 && p <= 65535) ports.add(p); return ports; }
  const apiPort = readApiProbe(env).port;
  if (apiPort && apiPort > 0) ports.add(apiPort);
  const wsPort = Number(env.AGENT_WS_PORT || '28888');
  if (Number.isInteger(wsPort) && wsPort > 0 && wsPort <= 65535) ports.add(wsPort);
  return ports;
}

function normalizeHostAndCheckMetadata(rawHostname: string): { normalized: string; canonicalHost: string } {
  const normalized = unbracketHostname(rawHostname.toLowerCase()), canonicalHost = normalized.replace(/\.+$/u, '');
  if (!canonicalHost || normalized.length > 253 || /\s/u.test(normalized)) throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
  if (isDeniedMetadataHost(canonicalHost)) throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DENIED');
  return { normalized, canonicalHost };
}

export function parseHertzBeatOrigin(raw: unknown): ParsedHertzBeatOrigin {
  if (typeof raw !== 'string') throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
  const trimmed = raw.trim();
  if (!trimmed || /[\s@]/u.test(trimmed)) throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
  const origin = readOrigin(trimmed, false);
  if (!origin) throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
  const parsed = new URL(origin);
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
  const { normalized: hostname, canonicalHost } = normalizeHostAndCheckMetadata(parsed.hostname);
  const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
  return { origin, protocol: parsed.protocol, hostname, canonicalHost, port, localhostName: isLocalhostHost(canonicalHost) };
}

export function validateResolvedHertzBeatAddresses(
  addresses: readonly { address?: unknown }[],
  context: { canonicalHost: string; port: number; selfPorts: ReadonlySet<number> },
): ValidatedHertzBeatAddress[] {
  if (!Array.isArray(addresses) || !addresses.length) throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DNS_FAILED');
  const localhostName = isLocalhostHost(context.canonicalHost), validated: ValidatedHertzBeatAddress[] = [];
  for (const entry of addresses) {
    const address = entry?.address;
    if (typeof address !== 'string' || isIpv4MappedAddress(address)) throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DENIED');
    const version = isIP(address);
    if (version !== 4 && version !== 6) throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DENIED');
    const family = version === 4 ? 'ipv4' : 'ipv6';
    if (deniedBlockList.check(address, family) || ((localhostName || loopbackBlockList.check(address, family)) && context.selfPorts.has(context.port))) {
      throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DENIED');
    }
    validated.push({ address, family: version });
  }
  return validated;
}

export async function resolveAndValidateHertzBeatHost(
  hostname: string,
  options: { port: number; env?: NodeJS.ProcessEnv; selfPorts?: readonly number[]; lookup?: OriginDnsLookup; dnsTimeoutMs?: number },
): Promise<ValidatedHertzBeatAddress[]> {
  if (typeof hostname !== 'string' || !hostname || /\s/u.test(hostname) || !Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
  }
  const { normalized, canonicalHost } = normalizeHostAndCheckMetadata(hostname);
  const selfPorts = collectSelfPorts(options.env ?? process.env, options.selfPorts);
  if (isLocalhostHost(canonicalHost) && selfPorts.has(options.port)) throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DENIED');
  if (isIP(normalized) !== 0) return validateResolvedHertzBeatAddresses([{ address: normalized }], { canonicalHost, port: options.port, selfPorts });
  const lookup = options.lookup ?? ((host) => dns.lookup(host, { all: true, verbatim: true }));
  const addresses = await withTimeout(Promise.resolve().then(() => lookup(normalized)), options.dnsTimeoutMs ?? HERTZBEAT_DNS_TIMEOUT_MS, 'HERTZBEAT_ORIGIN_DNS_FAILED')
    .catch(() => { throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DNS_FAILED'); });
  return validateResolvedHertzBeatAddresses(addresses, { canonicalHost, port: options.port, selfPorts });
}

export function findHertzBeatOriginPolicyError(error: unknown): HertzBeatOriginPolicyError | null {
  let current: unknown = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current && typeof current === 'object' && !seen.has(current); depth++) {
    seen.add(current);
    if (current instanceof HertzBeatOriginPolicyError) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

export function createHertzBeatLookup(options: HertzBeatLookupOptions): LookupFunction {
  return (hostname, lookupOptions, callback) => {
    const isFn = typeof lookupOptions === 'function';
    const cb = (isFn ? lookupOptions : callback) as (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;
    const rawOpts = isFn ? undefined : lookupOptions as number | LookupOptions | undefined;
    const wantAll = typeof rawOpts === 'object' && rawOpts !== null && rawOpts.all === true;
    const reqFamily = typeof rawOpts === 'number' ? (rawOpts === 4 || rawOpts === 6 ? rawOpts : 0) : (rawOpts && typeof rawOpts === 'object' && (rawOpts.family === 4 || rawOpts.family === 6) ? rawOpts.family : 0);
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      const err = error instanceof Error ? (error as NodeJS.ErrnoException) : new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DNS_FAILED');
      if (wantAll) cb(err, []); else cb(err, '', 0);
    };
    const env = options.envProvider ? options.envProvider() : (options.env ?? process.env);
    void resolveAndValidateHertzBeatHost(hostname, { port: options.port, env, selfPorts: options.selfPorts, lookup: options.lookup, dnsTimeoutMs: options.dnsTimeoutMs }).then((validated) => {
      if (settled) return;
      const filtered = reqFamily !== 0 ? validated.filter((e) => e.family === reqFamily) : validated;
      if (!filtered.length) { fail(new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DNS_FAILED')); return; }
      settled = true;
      if (wantAll) cb(null, filtered.map((e) => ({ address: e.address, family: e.family })));
      else cb(null, filtered[0].address, filtered[0].family);
    }, fail);
  };
}

const hasRawAuthorityUserinfo = (rawUrl: string): boolean => {
  const s = rawUrl.indexOf('://');
  if (s === -1) return false;
  const rest = rawUrl.slice(s + 3), end = rest.search(/[/?#]/u);
  return (end === -1 ? rest : rest.slice(0, end)).includes('@');
};

async function normalizeFetchInput(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<{ url: URL; rawUrl: string; init: UndiciRequestInit }> {
  const parseUrl = (s: string) => { try { return new URL(s); } catch { throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID'); } };
  if (typeof input === 'string') {
    if (/[\u0000-\u001f\u007f]/u.test(input)) throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
    return { url: parseUrl(input), rawUrl: input, init: { ...(init as UndiciRequestInit | undefined) } };
  }
  if (input instanceof URL) return { url: input, rawUrl: input.href, init: { ...(init as UndiciRequestInit | undefined) } };
  if (input && typeof input === 'object' && 'url' in input) {
    const url = parseUrl(input.url), mergedHeaders = new Headers(input.headers);
    if (init?.headers) new Headers(init.headers).forEach((v, k) => mergedHeaders.set(k, v));
    const method = init?.method ?? input.method;
    let body = (init as UndiciRequestInit | undefined)?.body;
    if (body === undefined && input.body !== null && method !== 'GET' && method !== 'HEAD') body = await input.arrayBuffer();
    return { url, rawUrl: input.url, init: { ...(init as UndiciRequestInit | undefined), method, headers: [...mergedHeaders.entries()], signal: init?.signal !== undefined ? init.signal : input.signal, ...(body !== undefined ? { body } : {}) } };
  }
  throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
}

export function createHertzBeatPinnedFetch(options: CreateHertzBeatPinnedFetchOptions = {}): HertzBeatPinnedFetchHandle {
  let pinnedOrigin: ParsedHertzBeatOrigin | null = null, pinnedOriginError: HertzBeatOriginPolicyError | null = null;
  if (options.origin !== undefined) {
    try { pinnedOrigin = parseHertzBeatOrigin(options.origin); }
    catch (error) { pinnedOriginError = error instanceof HertzBeatOriginPolicyError ? error : new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID'); }
  }
  const connectorsByPort = new Map<number, buildConnector.connector>();
  const resolveEnv = () => (options.envProvider ? options.envProvider() : (options.env ?? process.env));

  const getConnectorForPort = (port: number): buildConnector.connector => {
    let connector = connectorsByPort.get(port);
    if (!connector) {
      connector = buildConnector({
        ...(options.connect?.timeout !== undefined ? { timeout: options.connect.timeout } : {}),
        ...(options.connect?.autoSelectFamily !== undefined ? { autoSelectFamily: options.connect.autoSelectFamily } : {}),
        ...(options.connect?.autoSelectFamilyAttemptTimeout !== undefined ? { autoSelectFamilyAttemptTimeout: options.connect.autoSelectFamilyAttemptTimeout } : {}),
        ...(options.connect?.ca !== undefined ? { ca: options.connect.ca as string | Buffer | Array<string | Buffer> } : {}),
        rejectUnauthorized: true,
        lookup: createHertzBeatLookup({ port, env: options.env, envProvider: options.envProvider, selfPorts: options.selfPorts, lookup: options.lookup, dnsTimeoutMs: options.dnsTimeoutMs }),
      });
      if (connectorsByPort.size >= MAX_CONNECTOR_CACHE_SIZE) connectorsByPort.clear();
      connectorsByPort.set(port, connector);
    }
    return connector;
  };

  const validateEndpointBeforeConnect = (protocol: string, rawHostname: string, rawPort: string): number => {
    if (pinnedOriginError) throw pinnedOriginError;
    if (protocol !== 'http:' && protocol !== 'https:') throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
    const { normalized, canonicalHost } = normalizeHostAndCheckMetadata(rawHostname);
    const port = rawPort ? Number(rawPort) : (protocol === 'https:' ? 443 : 80);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
    if (pinnedOrigin && (protocol !== pinnedOrigin.protocol || normalized !== pinnedOrigin.hostname || port !== pinnedOrigin.port)) {
      throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DENIED');
    }
    const selfPorts = collectSelfPorts(resolveEnv(), options.selfPorts);
    if (isLocalhostHost(canonicalHost) && selfPorts.has(port)) throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DENIED');
    if (isIP(normalized) !== 0) validateResolvedHertzBeatAddresses([{ address: normalized }], { canonicalHost, port, selfPorts });
    return port;
  };

  const dispatcher = new Agent({
    maxRedirections: 0,
    ...(options.keepAliveTimeout !== undefined ? { keepAliveTimeout: options.keepAliveTimeout } : {}),
    ...(options.keepAliveMaxTimeout !== undefined ? { keepAliveMaxTimeout: options.keepAliveMaxTimeout } : {}),
    connect: (connectOpts, callback) => {
      try {
        const port = validateEndpointBeforeConnect(connectOpts.protocol, typeof connectOpts.hostname === 'string' ? connectOpts.hostname : '', connectOpts.port ?? '');
        getConnectorForPort(port)(connectOpts, callback);
      } catch (error) {
        callback(error instanceof Error ? error : new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DENIED'), null);
      }
    },
  });

  const pinnedFetch: typeof fetch = async (input, init) => {
    if (pinnedOriginError) throw pinnedOriginError;
    const { url, rawUrl, init: normalizedInit } = await normalizeFetchInput(input, init);
    if (url.username || url.password || hasRawAuthorityUserinfo(rawUrl)) throw new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_INVALID');
    validateEndpointBeforeConnect(url.protocol, url.hostname, url.port);
    return await undiciFetch(url, { ...normalizedInit, redirect: 'error', dispatcher }) as unknown as Response;
  };

  let closePromise: Promise<void> | null = null, destroyPromise: Promise<void> | null = null;
  return {
    fetch: pinnedFetch, dispatcher,
    close: () => destroyPromise ?? (closePromise ??= dispatcher.close().finally(() => connectorsByPort.clear())),
    destroy: (error) => (destroyPromise ??= dispatcher.destroy(error ?? null).finally(() => connectorsByPort.clear())),
  };
}
