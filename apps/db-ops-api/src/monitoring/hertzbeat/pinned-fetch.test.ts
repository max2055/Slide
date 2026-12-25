import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { TLSSocket } from 'node:tls';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTempDirTracker } from '../../../tests/helpers/index.js';
import {
  HERTZBEAT_DNS_TIMEOUT_MS,
  HertzBeatOriginPolicyError,
  createHertzBeatLookup,
  createHertzBeatPinnedFetch,
  findHertzBeatOriginPolicyError,
  isIpv4MappedAddress,
  parseHertzBeatOrigin,
  validateResolvedHertzBeatAddresses,
} from './pinned-fetch.js';

function invokeLookup(
  lookup: ReturnType<typeof createHertzBeatLookup>,
  hostname: string,
  options?: Parameters<ReturnType<typeof createHertzBeatLookup>>[1] | number,
): Promise<{ address?: string; family?: number; list?: Array<{ address: string; family: number }> }> {
  return new Promise((resolve, reject) => {
    const cb = (err: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) =>
      err ? reject(err) : resolve(Array.isArray(address) ? { list: address } : { address, family });
    if (options === undefined) (lookup as unknown as (h: string, c: typeof cb) => void)(hostname, cb);
    else lookup(hostname, options as never, cb as never);
  });
}

function generateSelfSignedCert(commonName: string): { key: Buffer; cert: Buffer } {
  const temps = createTempDirTracker('slide-hb-tls-');
  try {
    const dir = temps.make();
    const [cfgPath, keyPath, certPath] = ['openssl.cnf', 'key.pem', 'cert.pem'].map((f) => join(dir, f));
    writeFileSync(cfgPath, `[req]\ndistinguished_name = dn\nx509_extensions = v3_req\nprompt = no\n[dn]\nCN = ${commonName}\n[v3_req]\nbasicConstraints = critical, CA:TRUE\nkeyUsage = critical, digitalSignature, keyEncipherment, keyCertSign\nextendedKeyUsage = serverAuth\nsubjectAltName = DNS:${commonName}`);
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', keyPath, '-out', certPath, '-config', cfgPath], { stdio: 'pipe' });
    return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
  } finally { temps.cleanup(); }
}

async function withPinned<T>(opts: Parameters<typeof createHertzBeatPinnedFetch>[0], fn: (pinned: ReturnType<typeof createHertzBeatPinnedFetch>) => Promise<T>): Promise<T> {
  const pinned = createHertzBeatPinnedFetch(opts);
  try { return await fn(pinned); } finally { await pinned.close(); }
}

describe('pinned-fetch policy & lookup unit tests (#1237)', () => {
  it('supports both { all: true } and single-address lookup callback signatures and family filtering', async () => {
    const lookup = createHertzBeatLookup({ port: 1157, selfPorts: [3000, 28888], lookup: async () => [{ address: '10.10.0.5' }, { address: 'fd00:1234::5' }] });
    expect((await invokeLookup(lookup, 'hb.internal', { all: true })).list).toEqual([{ address: '10.10.0.5', family: 4 }, { address: 'fd00:1234::5', family: 6 }]);
    expect(await invokeLookup(lookup, 'hb.internal', {})).toEqual({ address: '10.10.0.5', family: 4 });
    expect(await invokeLookup(lookup, 'hb.internal', { all: false })).toEqual({ address: '10.10.0.5', family: 4 });
    expect(await invokeLookup(lookup, 'hb.internal')).toEqual({ address: '10.10.0.5', family: 4 });
    expect((await invokeLookup(lookup, 'hb.internal', { all: true, family: 6 })).list).toEqual([{ address: 'fd00:1234::5', family: 6 }]);
    expect(await invokeLookup(lookup, 'hb.internal', { all: false, family: 6 })).toEqual({ address: 'fd00:1234::5', family: 6 });
    expect(await invokeLookup(lookup, 'hb.internal', 6)).toEqual({ address: 'fd00:1234::5', family: 6 });

    const ipv4Only = createHertzBeatLookup({ port: 1157, selfPorts: [3000], lookup: async () => [{ address: '10.10.0.5' }] });
    await expect(invokeLookup(ipv4Only, 'hb.internal', { all: true, family: 6 })).rejects.toThrow('HERTZBEAT_ORIGIN_DNS_FAILED');
  });

  it('fails closed across the entire address list if any A/AAAA record is denied, even when filtering by family', async () => {
    const deniedAddrs = [
      ['AWS/GCP metadata mixed with RFC1918', '169.254.169.254'], ['Alibaba metadata mixed', '100.100.100.200'],
      ['Azure wire server mixed', '168.63.129.16'], ['IPv6 link-local mixed with legal IPv4', 'fe80::1'],
      ['IPv6 EC2 IMDS mixed with legal IPv4', 'fd00:ec2::254'], ['NAT64 prefix mixed', '64:ff9b::169.254.169.254'],
      ['6to4 prefix mixed', '2002:a9fe:a9fe::1'], ['0.0.0.0/8 mixed', '0.0.0.0'],
      ['IPv4-mapped IPv6 mixed', '::ffff:10.0.0.1'], ['IPv6 zone ID mixed', 'fe80::1%en0'],
    ] as const;
    for (const [name, bad] of deniedAddrs) {
      const lookup = createHertzBeatLookup({ port: 1157, selfPorts: [3000], lookup: async () => [{ address: '10.0.0.1' }, { address: bad }] });
      await expect(invokeLookup(lookup, 'mixed.internal', { all: true, family: 4 }), name).rejects.toThrow('HERTZBEAT_ORIGIN_DENIED');
      await expect(invokeLookup(lookup, 'mixed.internal', { all: false, family: 4 }), name).rejects.toThrow('HERTZBEAT_ORIGIN_DENIED');
    }
  });

  it('rejects all IPv4-mapped IPv6 spellings and self-port loopback/localhost targets', async () => {
    for (const mapped of ['::ffff:127.0.0.1', '::ffff:169.254.169.254', '::ffff:10.0.0.1', '::ffff:7f00:1', '::FFFF:A9FE:A9FE', '0:0:0:0:0:ffff:127.0.0.1', '0000:0000:0000:0000:0000:ffff:a9fe:a9fe', '::ffff:0:127.0.0.1']) {
      expect(isIpv4MappedAddress(mapped), mapped).toBe(true);
      expect(() => validateResolvedHertzBeatAddresses([{ address: mapped }], { canonicalHost: 'hb.internal', port: 1157, selfPorts: new Set([3000]) }), mapped).toThrow('HERTZBEAT_ORIGIN_DENIED');
    }

    const selfPortLookup = createHertzBeatLookup({ port: 3000, selfPorts: [3000, 28888], lookup: async () => [{ address: '10.0.0.1' }] });
    for (const host of ['localhost', 'localhost.', 'api.localhost', 'api.localhost.', '127.0.0.1', '::1', '0:0:0:0:0:0:0:1']) {
      await expect(invokeLookup(selfPortLookup, host, { all: true }), host).rejects.toThrow('HERTZBEAT_ORIGIN_DENIED');
    }
    const rebindLoopback = createHertzBeatLookup({ port: 28888, selfPorts: [3000, 28888], lookup: async () => [{ address: '127.0.0.1' }] });
    await expect(invokeLookup(rebindLoopback, 'rebind.internal', { all: true })).rejects.toThrow('HERTZBEAT_ORIGIN_DENIED');
  });

  it('times out hung DNS lookups after 5s and fails closed on empty/erroring lookups', async () => {
    vi.useFakeTimers();
    try {
      const hung = createHertzBeatLookup({ port: 1157, selfPorts: [3000], lookup: () => new Promise(() => {}) });
      const assertion = expect(invokeLookup(hung, 'slow.internal', { all: true })).rejects.toThrow('HERTZBEAT_ORIGIN_DNS_FAILED');
      await vi.advanceTimersByTimeAsync(HERTZBEAT_DNS_TIMEOUT_MS + 1);
      await assertion;
    } finally { vi.useRealTimers(); }

    await expect(invokeLookup(createHertzBeatLookup({ port: 1157, selfPorts: [3000], lookup: async () => [] }), 'empty.internal', { all: true })).rejects.toThrow('HERTZBEAT_ORIGIN_DNS_FAILED');
    await expect(invokeLookup(createHertzBeatLookup({ port: 1157, selfPorts: [3000], lookup: async () => { throw new Error('ENOTFOUND'); } }), 'nx.internal', { all: false })).rejects.toThrow('HERTZBEAT_ORIGIN_DNS_FAILED');
  });

  it('extracts HertzBeatOriginPolicyError across wrapped cause chains', () => {
    const root = new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DENIED');
    expect(findHertzBeatOriginPolicyError(new TypeError('fetch failed', { cause: new Error('connect', { cause: root }) }))).toBe(root);
    expect(findHertzBeatOriginPolicyError(new Error('unrelated'))).toBeNull();
    expect(parseHertzBeatOrigin('http://127.0.0.1:1157')).toMatchObject({ origin: 'http://127.0.0.1:1157', hostname: '127.0.0.1', port: 1157 });
  });
});

describe('createHertzBeatPinnedFetch real HTTP/HTTPS integration (#1237)', () => {
  let httpServer: http.Server;
  let httpPort: number;
  let httpHits: Array<{ url: string; host: string | undefined; method: string | undefined; body: string }> = [];
  let ipv6Server: http.Server | null = null;
  let ipv6Port: number | null = null;
  let httpsServer: https.Server;
  let httpsPort: number;
  let httpsCertPem: Buffer;
  let lastTlsServername: string | undefined;
  let lastHttpsHost: string | undefined;

  beforeAll(async () => {
    httpServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        httpHits.push({ url: req.url ?? '', host: req.headers.host, method: req.method, body });
        if (req.url === '/redirect-metadata') { res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' }); res.end(); return; }
        if (req.url === '/redirect-local') { res.writeHead(302, { location: `http://127.0.0.1:${httpPort}/secret-target` }); res.end(); return; }
        if (req.url === '/close-after') { res.writeHead(200, { 'content-type': 'application/json', connection: 'close' }); res.end(JSON.stringify({ ok: true, host: req.headers.host })); return; }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, host: req.headers.host, method: req.method, body }));
      });
    });
    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
    httpPort = (httpServer.address() as AddressInfo).port;

    try {
      const s6 = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, ipv6: true, host: req.headers.host })); });
      await new Promise<void>((resolve, reject) => { s6.once('error', reject); s6.listen(0, '::1', () => resolve()); });
      ipv6Server = s6;
      ipv6Port = (s6.address() as AddressInfo).port;
    } catch { ipv6Server = null; ipv6Port = null; }

    const { key, cert } = generateSelfSignedCert('hb.internal');
    httpsCertPem = cert;
    httpsServer = https.createServer({ key, cert }, (req, res) => {
      lastTlsServername = (req.socket as TLSSocket).servername || undefined;
      lastHttpsHost = req.headers.host;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, sni: lastTlsServername, host: req.headers.host }));
    });
    await new Promise<void>((r) => httpsServer.listen(0, '127.0.0.1', r));
    httpsPort = (httpsServer.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((r) => httpServer.close(() => r()));
    if (ipv6Server) await new Promise<void>((r) => ipv6Server!.close(() => r()));
    await new Promise<void>((r) => httpsServer.close(() => r()));
  });

  it('connects to legal loopback IP, IPv6, and domain with both autoSelectFamily=true (all:true) and false (single)', async () => {
    httpHits = [];
    for (const autoSelectFamily of [true, false]) {
      let dispatcher!: ReturnType<typeof createHertzBeatPinnedFetch>['dispatcher'];
      await withPinned({ origin: `http://hb.internal:${httpPort}`, selfPorts: [3000, 28888], lookup: async () => [{ address: '127.0.0.1' }], connect: { autoSelectFamily } }, async (pinned) => {
        dispatcher = pinned.dispatcher;
        const res = await pinned.fetch(new URL('/api/summary', `http://hb.internal:${httpPort}`));
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ ok: true, host: `hb.internal:${httpPort}` });
      });
      expect(dispatcher.closed).toBe(true);
      expect(dispatcher.destroyed).toBe(true);
    }

    await withPinned({ origin: `http://127.0.0.1:${httpPort}`, selfPorts: [3000, 28888] }, async (pinned) => {
      const res = await pinned.fetch(new Request(`http://127.0.0.1:${httpPort}/api/post`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ping: 1 }) }));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, method: 'POST', body: '{"ping":1}' });
    });

    if (ipv6Port !== null) {
      await withPinned({ origin: `http://[::1]:${ipv6Port}`, selfPorts: [3000, 28888] }, async (pinned) => {
        const res = await pinned.fetch(`http://[::1]:${ipv6Port}/api/summary`);
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ ok: true, ipv6: true });
      });
    }
  });

  it('blocks DNS rebinding on second connection when DNS switches from legal IP to 169.254.169.254', async () => {
    httpHits = [];
    let callCount = 0;
    await withPinned({
      origin: `http://rebind.internal:${httpPort}`, selfPorts: [3000, 28888],
      lookup: async () => (++callCount === 1 ? [{ address: '127.0.0.1' }] : [{ address: '169.254.169.254' }]),
    }, async (pinned) => {
      const res1 = await pinned.fetch(`http://rebind.internal:${httpPort}/close-after`);
      expect(res1.status).toBe(200);
      expect(await res1.json()).toMatchObject({ ok: true, host: `rebind.internal:${httpPort}` });

      let caught: unknown;
      try { await pinned.fetch(`http://rebind.internal:${httpPort}/api/summary`); } catch (err) { caught = err; }
      expect(findHertzBeatOriginPolicyError(caught)?.code).toBe('HERTZBEAT_ORIGIN_DENIED');
      expect(callCount).toBe(2);
      expect(httpHits).toHaveLength(1);
    });
  });

  it('blocks multi-record bypass, IPv4-mapped IPv6 literals, self-port loopback, DNS timeout, and origin mismatch before dialing', async () => {
    httpHits = [];
    const cases: Array<[Parameters<typeof createHertzBeatPinnedFetch>[0], string, string]> = [
      [{ origin: `http://mixed.internal:${httpPort}`, selfPorts: [3000], lookup: async () => [{ address: '127.0.0.1' }, { address: '169.254.169.254' }] }, `http://mixed.internal:${httpPort}/api`, 'HERTZBEAT_ORIGIN_DENIED'],
      [{ origin: `http://127.0.0.1:${httpPort}`, selfPorts: [httpPort] }, `http://127.0.0.1:${httpPort}/api`, 'HERTZBEAT_ORIGIN_DENIED'],
      [{ origin: `http://self.internal:${httpPort}`, selfPorts: [httpPort], lookup: async () => [{ address: '127.0.0.1' }] }, `http://self.internal:${httpPort}/api`, 'HERTZBEAT_ORIGIN_DENIED'],
      [{ origin: `http://[::ffff:127.0.0.1]:${httpPort}`, selfPorts: [3000] }, `http://[::ffff:127.0.0.1]:${httpPort}/api`, 'HERTZBEAT_ORIGIN_DENIED'],
      [{ origin: `http://slow.internal:${httpPort}`, selfPorts: [3000], dnsTimeoutMs: 40, lookup: () => new Promise(() => {}) }, `http://slow.internal:${httpPort}/api`, 'HERTZBEAT_ORIGIN_DNS_FAILED'],
      [{ origin: `http://hb.internal:${httpPort}`, selfPorts: [3000], lookup: async () => [{ address: '127.0.0.1' }] }, `http://127.0.0.1:${httpPort}/api`, 'HERTZBEAT_ORIGIN_DENIED'],
    ];
    for (const [opts, url, code] of cases) {
      await withPinned(opts, async (pinned) => {
        let err: unknown;
        try { await pinned.fetch(url); } catch (e) { err = e; }
        expect(findHertzBeatOriginPolicyError(err)?.code).toBe(code);
      });
    }
    expect(httpHits).toHaveLength(0);
  });

  it('rejects HTTP 302 redirects even if caller requests redirect: follow', async () => {
    httpHits = [];
    await withPinned({ origin: `http://127.0.0.1:${httpPort}`, selfPorts: [3000] }, async (pinned) => {
      await expect(pinned.fetch(`http://127.0.0.1:${httpPort}/redirect-metadata`, { redirect: 'follow' })).rejects.toThrow();
      await expect(pinned.fetch(`http://127.0.0.1:${httpPort}/redirect-local`, { redirect: 'follow' })).rejects.toThrow();
      expect(httpHits.map((h) => h.url)).toEqual(['/redirect-metadata', '/redirect-local']);
    });
  });

  it('preserves HTTPS TLS SNI, Host header, and strict certificate hostname verification', async () => {
    lastTlsServername = undefined;
    lastHttpsHost = undefined;
    await withPinned({ origin: `https://hb.internal:${httpsPort}`, selfPorts: [3000], lookup: async () => [{ address: '127.0.0.1' }], connect: { ca: httpsCertPem } }, async (pinned) => {
      const res = await pinned.fetch(`https://hb.internal:${httpsPort}/api/summary`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, sni: 'hb.internal', host: `hb.internal:${httpsPort}` });
      expect(lastTlsServername).toBe('hb.internal');
      expect(lastHttpsHost).toBe(`hb.internal:${httpsPort}`);
    });

    await withPinned({ origin: `https://wrong.internal:${httpsPort}`, selfPorts: [3000], lookup: async () => [{ address: '127.0.0.1' }], connect: { ca: httpsCertPem } }, async (pinned) => {
      let tlsError: unknown;
      try { await pinned.fetch(`https://wrong.internal:${httpsPort}/api/summary`); } catch (err) { tlsError = err; }
      expect(tlsError).toBeInstanceOf(Error);
      expect((tlsError as { cause?: { code?: string } })?.cause?.code).toBe('ERR_TLS_CERT_ALTNAME_INVALID');
    });
  });

  it('closes and destroys the undici dispatcher idempotently without leaking', async () => {
    const pinned = createHertzBeatPinnedFetch({ origin: `http://127.0.0.1:${httpPort}`, selfPorts: [3000] });
    const res = await pinned.fetch(`http://127.0.0.1:${httpPort}/api/summary`);
    expect(res.status).toBe(200);
    await res.text();
    expect(pinned.dispatcher.closed).toBe(false);

    await Promise.all([pinned.close(), pinned.close()]);
    expect(pinned.dispatcher.closed).toBe(true);
    expect(pinned.dispatcher.destroyed).toBe(true);

    const pinned2 = createHertzBeatPinnedFetch({ origin: `http://127.0.0.1:${httpPort}`, selfPorts: [3000] });
    await pinned2.destroy();
    expect(pinned2.dispatcher.destroyed).toBe(true);
  });
});
