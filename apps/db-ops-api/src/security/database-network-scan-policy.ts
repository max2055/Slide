export const databaseScanProfiles = Object.freeze({
  common_databases: Object.freeze([1433, 1521, 27017, 3306, 5236, 5432, 6379, 9200]),
  databases_and_ssh: Object.freeze([22, 1433, 1521, 27017, 3306, 5236, 5432, 6379, 9200]),
});

const MAX_SCAN_PORTS = 32;

export type DatabaseScanProfile = keyof typeof databaseScanProfiles;
export interface DatabaseScanRequest { cidr: string; profile: string; ports?: readonly number[]; }
export interface AuthorizedDatabaseScanRequest { cidr: string; profile: DatabaseScanProfile; ports: readonly number[]; }
interface Cidr { value: number; prefix: number; start: number; end: number; }

const STRICT_OCTET_RE = /^(?:0|[1-9]\d{0,2})$/;
const STRICT_CIDR_RE = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}\/(?:0|[1-9]\d?)$/;

function parseIpv4(value: string): number | undefined {
  const parts = value.split('.');
  if (parts.length !== 4 || parts.some(p => !STRICT_OCTET_RE.test(p))) return undefined;
  const octets = parts.map(Number);
  if (octets.some(p => !Number.isInteger(p) || p < 0 || p > 255)) return undefined;
  return ((((octets[0] * 256) + octets[1]) * 256 + octets[2]) * 256 + octets[3]) >>> 0;
}

const BLOCKED_EXACT_SCAN_IPS = [
  parseIpv4('100.100.100.200')!, // Alibaba Cloud metadata
  parseIpv4('168.63.129.16')!,   // Azure WireServer
  parseIpv4('192.0.0.192')!,     // Oracle Cloud metadata
] as const;

const BLOCKED_SCAN_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x00000000, 0x00ffffff], // 0.0.0.0/8 unspecified
  [0x7f000000, 0x7fffffff], // 127.0.0.0/8 loopback
  [0xa9fe0000, 0xa9feffff], // 169.254.0.0/16 link-local / IMDS
  [0xe0000000, 0xffffffff], // 224.0.0.0/3 multicast & reserved/broadcast
];

export function isBlockedScanIp(ipNum: number): boolean {
  const unsigned = ipNum >>> 0;
  for (const [start, end] of BLOCKED_SCAN_RANGES) {
    if (unsigned >= start && unsigned <= end) return true;
  }
  return BLOCKED_EXACT_SCAN_IPS.includes(unsigned);
}

/** Rejects target CIDRs overlapping unspecified, loopback, link-local/IMDS, cloud metadata IPs, or multicast/reserved ranges. */
export function cidrIntersectsBlockedScanRange(start: number, end: number): boolean {
  const uStart = start >>> 0;
  const uEnd = end >>> 0;
  for (const [bStart, bEnd] of BLOCKED_SCAN_RANGES) {
    if (uStart <= bEnd && uEnd >= bStart) return true;
  }
  return BLOCKED_EXACT_SCAN_IPS.some((ip) => ip >= uStart && ip <= uEnd);
}

function parseCidr(value: unknown, minimumPrefix = 24): Cidr {
  if (typeof value !== 'string' || !STRICT_CIDR_RE.test(value)) throw new Error('CIDR_INVALID');
  const [address, prefixText] = value.split('/');
  const parsed = parseIpv4(address), prefix = Number(prefixText);
  if (parsed === undefined || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) throw new Error('CIDR_INVALID');
  if (prefix < minimumPrefix) throw new Error('CIDR_TOO_LARGE');
  const blockSize = 2 ** (32 - prefix), start = parsed - (parsed % blockSize);
  if (start !== parsed) throw new Error('CIDR_NOT_NETWORK');
  return { value: parsed, prefix, start, end: start + blockSize - 1 };
}

const normalizeCidr = (c: Cidr): string =>
  `${[Math.floor(c.start / 2 ** 24) % 256, Math.floor(c.start / 2 ** 16) % 256, Math.floor(c.start / 2 ** 8) % 256, c.start % 256].join('.')}/${c.prefix}`;

function resolveScanPorts(profile: DatabaseScanProfile, extraPorts: unknown): readonly number[] {
  const base = databaseScanProfiles[profile];
  if (extraPorts === undefined) return base;
  if (!Array.isArray(extraPorts) || extraPorts.length === 0 || extraPorts.length > MAX_SCAN_PORTS) {
    throw new Error('SCAN_PORTS_INVALID');
  }
  const merged = new Set<number>(base);
  for (const raw of extraPorts) {
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 65535) {
      throw new Error('SCAN_PORTS_INVALID');
    }
    merged.add(raw);
  }
  if (merged.size > MAX_SCAN_PORTS) throw new Error('SCAN_PORTS_INVALID');
  return Object.freeze([...merged].sort((a, b) => a - b));
}

export function authorizeDatabaseScanTarget(input: DatabaseScanRequest, options: { allowedCidrs?: readonly string[]; production?: boolean } = {}): AuthorizedDatabaseScanRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('SCAN_INPUT_INVALID');
  const target = parseCidr(input.cidr);
  if (!Object.hasOwn(databaseScanProfiles, input.profile)) throw new Error('SCAN_PROFILE_INVALID');
  if (cidrIntersectsBlockedScanRange(target.start, target.end)) throw new Error('SCAN_CIDR_DENIED');
  if (options.allowedCidrs !== undefined) {
    if (!Array.isArray(options.allowedCidrs)) throw new Error('SCAN_POLICY_NOT_CONFIGURED');
    let allowed: Cidr[];
    try { allowed = options.allowedCidrs.map(c => parseCidr(c, 0)); } catch { throw new Error('SCAN_POLICY_NOT_CONFIGURED'); }
    if (!allowed.some(c => target.start >= c.start && target.end <= c.end)) throw new Error('SCAN_CIDR_DENIED');
  } else if (options.production === true) throw new Error('SCAN_POLICY_NOT_CONFIGURED');
  const profile = input.profile as DatabaseScanProfile;
  return { cidr: normalizeCidr(target), profile, ports: resolveScanPorts(profile, input.ports) };
}
