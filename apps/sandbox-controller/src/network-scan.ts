import type { SandboxJob } from './sandbox-policy.js';

export const DATABASE_SCAN_PORTS = Object.freeze({
  common_databases: Object.freeze([1433, 1521, 27017, 3306, 5236, 5432, 6379, 9200]),
  databases_and_ssh: Object.freeze([22, 1433, 1521, 27017, 3306, 5236, 5432, 6379, 9200]),
});

const MAX_SCAN_PORTS = 32;

export type DatabaseScanProfile = keyof typeof DATABASE_SCAN_PORTS;
export interface DatabaseScanRequest { cidr: string; profile: string; ports?: readonly number[] }

const STRICT_OCTET_RE = /^(?:0|[1-9]\d{0,2})$/;
const STRICT_CIDR_RE = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}\/(?:0|[1-9]\d?)$/;

function parseIpv4(value: string): number | undefined {
  const parts = value.split('.');
  if (parts.length !== 4 || parts.some((p) => !STRICT_OCTET_RE.test(p))) return undefined;
  const octets = parts.map(Number);
  if (octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return undefined;
  return ((((octets[0] * 256) + octets[1]) * 256 + octets[2]) * 256 + octets[3]) >>> 0;
}

const formatIpv4 = (ip: number): string =>
  `${(ip >>> 24) & 0xff}.${(ip >>> 16) & 0xff}.${(ip >>> 8) & 0xff}.${ip & 0xff}`;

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

function cidrIntersectsBlockedRange(start: number, end: number): boolean {
  const uStart = start >>> 0;
  const uEnd = end >>> 0;
  for (const [bStart, bEnd] of BLOCKED_SCAN_RANGES) {
    if (uStart <= bEnd && uEnd >= bStart) return true;
  }
  return BLOCKED_EXACT_SCAN_IPS.some((ip) => ip >= uStart && ip <= uEnd);
}

export function parseDatabaseScanRequest(value: unknown): { cidr: string; profile: DatabaseScanProfile; ports: readonly number[] } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('SCAN_INPUT_INVALID');
  const input = value as Record<string, unknown>;
  if (typeof input.cidr !== 'string' || !STRICT_CIDR_RE.test(input.cidr)) throw new Error('CIDR_INVALID');
  const [address, prefixText] = input.cidr.split('/');
  const ip = parseIpv4(address);
  const prefix = Number(prefixText);
  if (ip === undefined || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) throw new Error('CIDR_INVALID');
  if (prefix < 24) throw new Error('CIDR_TOO_LARGE');
  const blockSize = 2 ** (32 - prefix);
  if (ip - (ip % blockSize) !== ip) throw new Error('CIDR_NOT_NETWORK');
  const end = (ip + blockSize - 1) >>> 0;
  if (cidrIntersectsBlockedRange(ip, end)) throw new Error('SCAN_CIDR_DENIED');
  if (typeof input.profile !== 'string' || !Object.hasOwn(DATABASE_SCAN_PORTS, input.profile)) throw new Error('SCAN_PROFILE_INVALID');
  const profile = input.profile as DatabaseScanProfile;
  let ports: readonly number[] = DATABASE_SCAN_PORTS[profile];
  if (input.ports !== undefined) {
    if (!Array.isArray(input.ports) || input.ports.length === 0 || input.ports.length > MAX_SCAN_PORTS) throw new Error('SCAN_PORTS_INVALID');
    const merged = new Set<number>(ports);
    for (const raw of input.ports) {
      if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 65535) throw new Error('SCAN_PORTS_INVALID');
      merged.add(raw);
    }
    if (merged.size > MAX_SCAN_PORTS) throw new Error('SCAN_PORTS_INVALID');
    ports = Object.freeze([...merged].sort((a, b) => a - b));
  }
  return { cidr: `${formatIpv4(ip)}/${prefix}`, profile, ports };
}

export function buildDatabaseScanJob(input: DatabaseScanRequest): SandboxJob {
  const request = parseDatabaseScanRequest(input);
  return {
    runtime: 'shell',
    executionProfile: 'database-network-scan',
    networkMode: 'restricted',
    timeoutMs: 120_000,
    command: [
      'nmap', '-n', '-Pn', '-sT', '--open', '--max-retries', '1', '--host-timeout', '15s',
      '-p', request.ports.join(','), request.cidr, '-oG', '-',
    ],
  };
}
