import { promises as dns } from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { securityEventService } from './security-event-service.js';
import { withTimeout } from '../promise-timeout.js';

export type TargetDnsLookup = (hostname: string) => Promise<Array<{ address: string }>>;

export interface AuthorizedTarget {
  hostname: string;
  address: string;
  port: number;
}

const ALWAYS_DENIED_CIDRS = [
  // Transition routes can translate an otherwise denied IPv4 destination.
  '64:ff9b::/96', '2002::/16',
  '0.0.0.0/8', '100.100.100.200/32', '168.63.129.16/32', '169.254.0.0/16',
  '192.0.0.192/32', '224.0.0.0/4', '240.0.0.0/4',
  '::/128', 'fe80::/10', 'ff00::/8', 'fd00:ec2::254/128',
];
const LOOPBACK_CIDRS = ['127.0.0.0/8', '::1/128'];
const TARGET_DNS_TIMEOUT_MS = 5_000;

function buildBlockList(cidrs: readonly string[]): BlockList {
  const list = new BlockList();
  for (const cidr of cidrs) {
    const slash = cidr.lastIndexOf('/');
    const address = slash === -1 ? cidr : cidr.slice(0, slash);
    const version = isIP(address);
    const prefix = slash === -1 ? (version === 4 ? 32 : 128) : Number(cidr.slice(slash + 1));
    list.addSubnet(address, prefix, version === 4 ? 'ipv4' : 'ipv6');
  }
  return list;
}

const DENIED_BLOCKLIST = buildBlockList(ALWAYS_DENIED_CIDRS);
const LOOPBACK_BLOCKLIST = buildBlockList(LOOPBACK_CIDRS);

function isIpv4MappedAddress(address: string): boolean {
  if (!address.includes(':')) return false;
  const lower = address.toLowerCase();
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

export interface TargetPolicyReasons<R extends string> {
  invalidHost: R;
  invalidPort: R;
  dnsFailed: R;
  addressDenied: R;
}

export async function authorizePolicyTarget<R extends string, E extends Error>(
  input: { host: unknown; port: unknown } | null | undefined,
  config: {
    eventType: 'database_target_denied' | 'network_device_target_denied' | 'server_target_denied';
    reasons: TargetPolicyReasons<R>;
    createError: (reasonCode: R) => E;
    strictHostname?: boolean;
    allowManagedLoopback?: boolean;
    lookup?: TargetDnsLookup;
  },
): Promise<AuthorizedTarget> {
  const deny = (reasonCode: R): E => {
    void securityEventService.record({ eventType: config.eventType, reasonCode }).catch(() => undefined);
    return config.createError(reasonCode);
  };

  const allowLoopback = Boolean(config.allowManagedLoopback);
  const hostname = typeof input?.host === 'string' ? input.host.trim().toLowerCase() : '';
  if (
    !hostname
    || (hostname === 'localhost' && !allowLoopback)
    || /[\s/\\[\]\u0000-\u001f\u007f]/.test(hostname)
    || (config.strictHostname && (
      hostname.length > 253
      || (hostname.includes(':') ? isIP(hostname) !== 6 : !/^[a-z0-9._-]+$/.test(hostname))
    ))
  ) {
    throw deny(config.reasons.invalidHost);
  }

  const port = Number(input?.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw deny(config.reasons.invalidPort);
  }

  const addresses = isIP(hostname)
    ? [{ address: hostname }]
    : await withTimeout(
      (config.lookup ?? ((host) => dns.lookup(host, { all: true, verbatim: true })))(hostname),
      TARGET_DNS_TIMEOUT_MS,
      config.reasons.dnsFailed,
    ).catch(() => { throw deny(config.reasons.dnsFailed); });

  if (!Array.isArray(addresses) || addresses.length === 0 || addresses.some((e) => !e || typeof e.address !== 'string')) {
    throw deny(config.reasons.dnsFailed);
  }

  // Require every DNS answer to be authorized so mixed results cannot rely on resolver ordering.
  const authorized = addresses.filter(({ address }) => {
    if (isIpv4MappedAddress(address)) return false;
    const version = isIP(address);
    const family = version === 4 ? 'ipv4' : version === 6 ? 'ipv6' : undefined;
    if (!family) return false;
    const isLoopback = LOOPBACK_BLOCKLIST.check(address, family);
    if (isLoopback || hostname === 'localhost') return Boolean(isLoopback && allowLoopback);
    return !DENIED_BLOCKLIST.check(address, family);
  });
  if (authorized.length !== addresses.length) {
    throw deny(config.reasons.addressDenied);
  }

  authorized.sort((a, b) => Number(isIP(b.address) === 4) - Number(isIP(a.address) === 4));
  return { hostname, address: authorized[0].address, port };
}
