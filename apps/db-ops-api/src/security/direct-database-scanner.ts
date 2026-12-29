import net from 'node:net';
import { randomUUID } from 'node:crypto';
import type { DatabaseScanProfile } from './database-network-scan-policy.js';

export interface DiscoveredDatabaseEndpoint {
  host: string;
  port: number;
  databaseType: string;
  state: 'open';
  protocolVerified?: boolean;
  version?: string | null;
}

export interface DirectDatabaseScanResult {
  scanId: string;
  scanMode: 'direct';
  status: 'completed';
  cidr: string;
  profile: DatabaseScanProfile;
  hostsScanned: number;
  hostsWithOpenPorts: number;
  openPorts: number;
  results: DiscoveredDatabaseEndpoint[];
  outputTruncated: boolean;
}

export interface DirectTcpProbeResult {
  open: boolean;
  databaseType: string;
  protocolVerified?: boolean;
  version?: string | null;
}

export type DirectEndpointProber = (
  host: string,
  port: number,
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<DirectTcpProbeResult>;

const PORT_TO_DB_TYPE: Readonly<Record<number, string>> = Object.freeze({
  22: 'ssh',
  1433: 'mssql',
  1521: 'oracle',
  3306: 'mysql',
  5236: 'dameng',
  5432: 'postgresql',
  6379: 'redis',
  9200: 'elasticsearch',
  27017: 'mongodb',
});

const PG_SSL_REQUEST = Buffer.from([0x00, 0x00, 0x00, 0x08, 0x04, 0xd2, 0x16, 0x2f]);
const SAFE_VERSION_RE = /^[A-Za-z0-9._+-]{1,48}$/;
const MAX_RESULTS = 256;

function parseIpv4Number(ip: string): number {
  const parts = ip.split('.').map(Number);
  return (((parts[0] * 256) + parts[1]) * 256 + parts[2]) * 256 + parts[3];
}

function formatIpv4(num: number): string {
  return [
    Math.floor(num / 2 ** 24) % 256,
    Math.floor(num / 2 ** 16) % 256,
    Math.floor(num / 2 ** 8) % 256,
    num % 256,
  ].join('.');
}

const BLOCKED_EXACT_IPS = new Set([
  parseIpv4Number('100.100.100.200') >>> 0, // Alibaba Cloud metadata
  parseIpv4Number('168.63.129.16') >>> 0,   // Azure WireServer
  parseIpv4Number('192.0.0.192') >>> 0,     // Oracle Cloud metadata
]);
const STRICT_IPV4_RE = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;
const STRICT_PREFIX_RE = /^(?:0|[1-9]\d?)$/;

/** Always deny unspecified (0/8), loopback (127/8), link-local/IMDS (169.254/16), cloud metadata IPs, and multicast/reserved (>=224). */
export function isBlockedDirectScanIp(ipNum: number): boolean {
  const unsigned = ipNum >>> 0;
  const firstOctet = (unsigned >>> 24) & 0xff;
  const secondOctet = (unsigned >>> 16) & 0xff;
  if (firstOctet === 0 || firstOctet === 127) return true;
  if (firstOctet === 169 && secondOctet === 254) return true;
  if (firstOctet >= 224) return true;
  if (BLOCKED_EXACT_IPS.has(unsigned)) return true;
  return false;
}

export function expandDirectScanHosts(cidr: string): string[] {
  const parts = cidr.trim().split('/');
  if (parts.length !== 2) throw new Error('SCAN_CIDR_INVALID');
  const [address, prefixText] = parts;
  const octets = STRICT_IPV4_RE.exec(address);
  if (!octets || octets.slice(1).some((o) => Number(o) > 255)) throw new Error('SCAN_CIDR_INVALID');
  if (!STRICT_PREFIX_RE.test(prefixText)) throw new Error('SCAN_CIDR_INVALID');
  const prefix = Number(prefixText);
  if (!Number.isInteger(prefix) || prefix < 24 || prefix > 32) throw new Error('SCAN_CIDR_TOO_BROAD');
  const start = parseIpv4Number(address) >>> 0;
  const blockSize = 2 ** (32 - prefix);
  if (start % blockSize !== 0) throw new Error('SCAN_CIDR_INVALID');
  const end = start + blockSize - 1;
  // For /31 and /32 scan exact host addresses; for /24–/30 omit network and broadcast addresses.
  const first = prefix >= 31 ? start : start + 1;
  const last = prefix >= 31 ? end : end - 1;
  const hosts: string[] = [];
  for (let ip = first; ip <= last; ip++) {
    if (isBlockedDirectScanIp(ip)) continue;
    hosts.push(formatIpv4(ip));
  }
  return hosts;
}

/** Parse a MySQL protocol v10 initial handshake packet without sending any credentials. */
export function parseMysqlHandshakeVersion(chunk: Buffer): string | null {
  if (chunk.length < 7) return null;
  const seq = chunk[3];
  const protocolVersion = chunk[4];
  if (seq !== 0 || protocolVersion !== 0x0a) return null;
  const nulIndex = chunk.indexOf(0x00, 5);
  if (nulIndex <= 5 || nulIndex > 64) return null;
  const raw = chunk.subarray(5, nulIndex).toString('ascii').trim();
  return SAFE_VERSION_RE.test(raw) ? raw : null;
}

/** Parse an OpenSSH / SSH-2.0 banner without authenticating. */
export function parseSshBannerVersion(chunk: Buffer): string | null {
  const line = chunk.toString('ascii').split(/\r?\n/)[0]?.trim() ?? '';
  const match = /^SSH-[12]\.\d+-([A-Za-z0-9._+-]{1,48})/.exec(line);
  return match ? match[1] : null;
}

export function probeTcpDatabaseEndpoint(
  host: string,
  port: number,
  timeoutMs = 600,
  signal?: AbortSignal,
): Promise<DirectTcpProbeResult> {
  const defaultType = PORT_TO_DB_TYPE[port] ?? 'unknown';
  if (signal?.aborted) return Promise.resolve({ open: false, databaseType: defaultType });
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    let connected = false;
    let handshakeTimer: NodeJS.Timeout | undefined;
    const chunks: Buffer[] = [];

    const onAbort = () => finish({ open: false, databaseType: defaultType });
    const finish = (result: DirectTcpProbeResult) => {
      if (settled) return;
      settled = true;
      if (handshakeTimer) clearTimeout(handshakeTimer);
      signal?.removeEventListener('abort', onAbort);
      socket.removeAllListeners();
      socket.on('error', () => {});
      socket.destroy();
      resolve(result);
    };

    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    socket.setTimeout(timeoutMs);

    socket.once('connect', () => {
      connected = true;
      if (port === 22 || port === 3306) {
        handshakeTimer = setTimeout(() => {
          finish({ open: true, databaseType: defaultType, protocolVerified: false, version: null });
        }, Math.min(300, timeoutMs));
        return;
      }
      if (port === 5432) {
        socket.write(PG_SSL_REQUEST);
        handshakeTimer = setTimeout(() => {
          finish({ open: true, databaseType: defaultType, protocolVerified: false, version: null });
        }, Math.min(300, timeoutMs));
        return;
      }
      finish({ open: true, databaseType: defaultType, protocolVerified: false, version: null });
    });

    socket.on('data', (chunk: Buffer) => {
      if (!connected || settled) return;
      chunks.push(chunk);
      const combined = Buffer.concat(chunks);
      if (port === 22) {
        const version = parseSshBannerVersion(combined);
        if (version) {
          finish({ open: true, databaseType: 'ssh', protocolVerified: true, version });
          return;
        }
        if (combined.length >= 128 || combined.includes(0x0a)) {
          finish({ open: true, databaseType: defaultType, protocolVerified: false, version: null });
        }
        return;
      }
      if (port === 3306) {
        const version = parseMysqlHandshakeVersion(combined);
        if (version) {
          finish({ open: true, databaseType: 'mysql', protocolVerified: true, version });
          return;
        }
        if (combined.length >= 64) {
          finish({ open: true, databaseType: defaultType, protocolVerified: false, version: null });
        }
        return;
      }
      if (port === 5432 && combined.length >= 1) {
        const marker = combined[0];
        const verified = marker === 0x53 /* 'S' */ || marker === 0x4e /* 'N' */;
        finish({ open: true, databaseType: 'postgresql', protocolVerified: verified, version: null });
      }
    });

    socket.once('timeout', () => {
      finish(connected
        ? { open: true, databaseType: defaultType, protocolVerified: false, version: null }
        : { open: false, databaseType: defaultType });
    });
    socket.once('error', () => {
      finish(connected
        ? { open: true, databaseType: defaultType, protocolVerified: false, version: null }
        : { open: false, databaseType: defaultType });
    });
    socket.once('close', () => {
      finish(connected
        ? { open: true, databaseType: defaultType, protocolVerified: false, version: null }
        : { open: false, databaseType: defaultType });
    });

    socket.connect(port, host);
  });
}

export async function runDirectDatabaseScan(
  request: { cidr: string; profile: DatabaseScanProfile; ports: readonly number[] },
  options: {
    prober?: DirectEndpointProber;
    concurrency?: number;
    perProbeTimeoutMs?: number;
    overallTimeoutMs?: number;
    maxResults?: number;
    signal?: AbortSignal;
  } = {},
): Promise<DirectDatabaseScanResult> {
  const hosts = expandDirectScanHosts(request.cidr);
  const prober = options.prober ?? probeTcpDatabaseEndpoint;
  const concurrency = Math.min(Math.max(options.concurrency ?? 32, 1), 64);
  const perProbeTimeoutMs = Math.min(Math.max(options.perProbeTimeoutMs ?? 600, 100), 3_000);
  const overallTimeoutMs = Math.min(Math.max(options.overallTimeoutMs ?? 30_000, 1_000), 60_000);
  const maxResults = Math.min(Math.max(options.maxResults ?? MAX_RESULTS, 1), MAX_RESULTS);

  const tasks: Array<{ host: string; port: number }> = [];
  for (const host of hosts) {
    for (const port of request.ports) {
      tasks.push({ host, port });
    }
  }

  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (options.signal?.aborted) controller.abort();
  else options.signal?.addEventListener('abort', onParentAbort, { once: true });
  const overallTimer = setTimeout(() => controller.abort(), overallTimeoutMs);

  const results: DiscoveredDatabaseEndpoint[] = [];
  const probedHosts = new Set<string>();
  let outputTruncated = false;
  let cursor = 0;

  const worker = async () => {
    while (cursor < tasks.length && !controller.signal.aborted && !outputTruncated) {
      const idx = cursor++;
      const task = tasks[idx];
      if (!task) break;
      probedHosts.add(task.host);
      const probe: DirectTcpProbeResult = await prober(task.host, task.port, perProbeTimeoutMs, controller.signal).catch((): DirectTcpProbeResult => ({
        open: false,
        databaseType: PORT_TO_DB_TYPE[task.port] ?? 'unknown',
      }));
      if (!probe.open) continue;
      if (results.length >= maxResults) {
        outputTruncated = true;
        continue;
      }
      results.push({
        host: task.host,
        port: task.port,
        databaseType: probe.databaseType,
        state: 'open',
        ...(probe.protocolVerified !== undefined ? { protocolVerified: probe.protocolVerified } : {}),
        ...(probe.version ? { version: probe.version } : {}),
      });
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(tasks.length, 1)) }, worker));
  } finally {
    clearTimeout(overallTimer);
    options.signal?.removeEventListener('abort', onParentAbort);
  }
  if (controller.signal.aborted) outputTruncated = true;
  results.sort((a, b) => a.host.localeCompare(b.host) || a.port - b.port);

  return {
    scanId: `direct-${randomUUID().slice(0, 12)}`,
    scanMode: 'direct',
    status: 'completed',
    cidr: request.cidr,
    profile: request.profile,
    hostsScanned: outputTruncated ? probedHosts.size : hosts.length,
    hostsWithOpenPorts: new Set(results.map((entry) => entry.host)).size,
    openPorts: results.length,
    results,
    outputTruncated,
  };
}
