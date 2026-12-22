import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TLSSocket } from 'node:tls';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
    const cb = (
      err: NodeJS.ErrnoException | null,
      address: string | Array<{ address: string; family: number }>,
      family?: number,
    ) => {
      if (err) {
        reject(err);
        return;
      }
      if (Array.isArray(address)) {
        resolve({ list: address });
      } else {
        resolve({ address, family });
      }
    };
    if (options === undefined) {
      (lookup as unknown as (h: string, c: typeof cb) => void)(hostname, cb);
    } else {
      lookup(hostname, options as never, cb as never);
    }
  });
}

function generateSelfSignedCert(commonName: string): { key: Buffer; cert: Buffer } {
  const dir = mkdtempSync(join(tmpdir(), 'slide-hb-tls-'));
  try {
    const cfgPath = join(dir, 'openssl.cnf');
    const keyPath = join(dir, 'key.pem');
    const certPath = join(dir, 'cert.pem');
    writeFileSync(cfgPath, [
      '[req]',
      'distinguished_name = dn',
      'x509_extensions = v3_req',
      'prompt = no',
      '[dn]',
      `CN = ${commonName}`,
      '[v3_req]',
      'basicConstraints = critical, CA:TRUE',
      'keyUsage = critical, digitalSignature, keyEncipherment, keyCertSign',
      'extendedKeyUsage = serverAuth',
      `subjectAltName = DNS:${commonName}`,
    ].join('\n'));
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', keyPath, '-out', certPath, '-config', cfgPath],
      { stdio: 'pipe' },
    );
    return {
      key: readFileSync(keyPath),
      cert: readFileSync(certPath),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('pinned-fetch policy & lookup unit tests (#1237)', () => {
  it('supports both { all: true } and single-address lookup callback signatures and family filtering', async () => {
    const lookup = createHertzBeatLookup({
      port: 1157,
      selfPorts: [3000, 28888],
      lookup: async () => [{ address: '10.10.0.5' }, { address: 'fd00:1234::5' }],
    });

    const allRes = await invokeLookup(lookup, 'hb.internal', { all: true });
    expect(allRes.list).toEqual([
      { address: '10.10.0.5', family: 4 },
      { address: 'fd00:1234::5', family: 6 },
    ]);

    const singleDefault = await invokeLookup(lookup, 'hb.internal', {});
    expect(singleDefault).toEqual({ address: '10.10.0.5', family: 4 });

    const singleExplicitFalse = await invokeLookup(lookup, 'hb.internal', { all: false });
    expect(singleExplicitFalse).toEqual({ address: '10.10.0.5', family: 4 });

    const twoArg = await invokeLookup(lookup, 'hb.internal');
    expect(twoArg).toEqual({ address: '10.10.0.5', family: 4 });

    const family6All = await invokeLookup(lookup, 'hb.internal', { all: true, family: 6 });
    expect(family6All.list).toEqual([{ address: 'fd00:1234::5', family: 6 }]);

    const family6Single = await invokeLookup(lookup, 'hb.internal', { all: false, family: 6 });
    expect(family6Single).toEqual({ address: 'fd00:1234::5', family: 6 });

    const numericFamily6 = await invokeLookup(lookup, 'hb.internal', 6);
    expect(numericFamily6).toEqual({ address: 'fd00:1234::5', family: 6 });

    // Missing requested family fails closed with HERTZBEAT_ORIGIN_DNS_FAILED.
    const ipv4OnlyLookup = createHertzBeatLookup({
      port: 1157,
      selfPorts: [3000],
      lookup: async () => [{ address: '10.10.0.5' }],
    });
    await expect(invokeLookup(ipv4OnlyLookup, 'hb.internal', { all: true, family: 6 }))
      .rejects.toThrow('HERTZBEAT_ORIGIN_DNS_FAILED');
  });

  it('fails closed across the entire address list if any A/AAAA record is denied, even when filtering by family', async () => {
    const mixedCases: Array<{ name: string; addresses: Array<{ address: string }> }> = [
      { name: 'AWS/GCP metadata mixed with RFC1918', addresses: [{ address: '10.0.0.1' }, { address: '169.254.169.254' }] },
      { name: 'Alibaba metadata mixed', addresses: [{ address: '10.0.0.1' }, { address: '100.100.100.200' }] },
      { name: 'Azure wire server mixed', addresses: [{ address: '10.0.0.1' }, { address: '168.63.129.16' }] },
      { name: 'IPv6 link-local mixed with legal IPv4', addresses: [{ address: '10.0.0.1' }, { address: 'fe80::1' }] },
      { name: 'IPv6 EC2 IMDS mixed with legal IPv4', addresses: [{ address: '10.0.0.1' }, { address: 'fd00:ec2::254' }] },
      { name: 'NAT64 prefix mixed', addresses: [{ address: '10.0.0.1' }, { address: '64:ff9b::169.254.169.254' }] },
      { name: '6to4 prefix mixed', addresses: [{ address: '10.0.0.1' }, { address: '2002:a9fe:a9fe::1' }] },
      { name: '0.0.0.0/8 mixed', addresses: [{ address: '10.0.0.1' }, { address: '0.0.0.0' }] },
      { name: 'IPv4-mapped IPv6 mixed', addresses: [{ address: '10.0.0.1' }, { address: '::ffff:10.0.0.1' }] },
      { name: 'IPv6 zone ID mixed', addresses: [{ address: '10.0.0.1' }, { address: 'fe80::1%en0' }] },
    ];

    for (const tc of mixedCases) {
      const lookup = createHertzBeatLookup({
        port: 1157,
        selfPorts: [3000],
        lookup: async () => tc.addresses,
      });
      // Reject even when caller asks only for family: 4!
      await expect(invokeLookup(lookup, 'mixed.internal', { all: true, family: 4 }), tc.name)
        .rejects.toThrow('HERTZBEAT_ORIGIN_DENIED');
      await expect(invokeLookup(lookup, 'mixed.internal', { all: false, family: 4 }), tc.name)
        .rejects.toThrow('HERTZBEAT_ORIGIN_DENIED');
    }
  });

  it('rejects all IPv4-mapped IPv6 spellings and self-port loopback/localhost targets', async () => {
    for (const mapped of [
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:10.0.0.1',
      '::ffff:7f00:1',
      '::FFFF:A9FE:A9FE',
      '0:0:0:0:0:ffff:127.0.0.1',
      '0000:0000:0000:0000:0000:ffff:a9fe:a9fe',
      '::ffff:0:127.0.0.1',
    ]) {
      expect(isIpv4MappedAddress(mapped), mapped).toBe(true);
      expect(() => validateResolvedHertzBeatAddresses([{ address: mapped }], {
        canonicalHost: 'hb.internal',
        port: 1157,
        selfPorts: new Set([3000]),
      }), mapped).toThrow('HERTZBEAT_ORIGIN_DENIED');
    }

    const selfPortLookup = createHertzBeatLookup({
      port: 3000,
      selfPorts: [3000, 28888],
      lookup: async () => [{ address: '10.0.0.1' }],
    });
    for (const host of ['localhost', 'localhost.', 'api.localhost', 'api.localhost.', '127.0.0.1', '::1', '0:0:0:0:0:0:0:1']) {
      await expect(invokeLookup(selfPortLookup, host, { all: true }), host)
        .rejects.toThrow('HERTZBEAT_ORIGIN_DENIED');
    }

    // Domain resolving to loopback on a Slide self port is also rejected.
    const rebindLoopback = createHertzBeatLookup({
      port: 28888,
      selfPorts: [3000, 28888],
      lookup: async () => [{ address: '127.0.0.1' }],
    });
    await expect(invokeLookup(rebindLoopback, 'rebind.internal', { all: true }))
      .rejects.toThrow('HERTZBEAT_ORIGIN_DENIED');
  });

  it('times out hung DNS lookups after 5s and fails closed on empty/erroring lookups', async () => {
    vi.useFakeTimers();
    try {
      const hungLookup = createHertzBeatLookup({
        port: 1157,
        selfPorts: [3000],
        lookup: () => new Promise(() => {}),
      });
      const pending = invokeLookup(hungLookup, 'slow.internal', { all: true });
      const assertion = expect(pending).rejects.toThrow('HERTZBEAT_ORIGIN_DNS_FAILED');
      await vi.advanceTimersByTimeAsync(HERTZBEAT_DNS_TIMEOUT_MS + 1);
      await assertion;
    } finally {
      vi.useRealTimers();
    }

    const emptyLookup = createHertzBeatLookup({
      port: 1157,
      selfPorts: [3000],
      lookup: async () => [],
    });
    await expect(invokeLookup(emptyLookup, 'empty.internal', { all: true }))
      .rejects.toThrow('HERTZBEAT_ORIGIN_DNS_FAILED');

    const throwingLookup = createHertzBeatLookup({
      port: 1157,
      selfPorts: [3000],
      lookup: async () => { throw new Error('ENOTFOUND'); },
    });
    await expect(invokeLookup(throwingLookup, 'nx.internal', { all: false }))
      .rejects.toThrow('HERTZBEAT_ORIGIN_DNS_FAILED');
  });

  it('extracts HertzBeatOriginPolicyError across wrapped cause chains', () => {
    const root = new HertzBeatOriginPolicyError('HERTZBEAT_ORIGIN_DENIED');
    const wrapped = new TypeError('fetch failed', { cause: new Error('connect', { cause: root }) });
    expect(findHertzBeatOriginPolicyError(wrapped)).toBe(root);
    expect(findHertzBeatOriginPolicyError(new Error('unrelated'))).toBeNull();
    expect(parseHertzBeatOrigin('http://127.0.0.1:1157')).toMatchObject({
      origin: 'http://127.0.0.1:1157',
      hostname: '127.0.0.1',
      port: 1157,
    });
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
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        httpHits.push({ url: req.url ?? '', host: req.headers.host, method: req.method, body });
        if (req.url === '/redirect-metadata') {
          res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
          res.end();
          return;
        }
        if (req.url === '/redirect-local') {
          res.writeHead(302, { location: `http://127.0.0.1:${httpPort}/secret-target` });
          res.end();
          return;
        }
        if (req.url === '/close-after') {
          res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
          res.end(JSON.stringify({ ok: true, host: req.headers.host }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, host: req.headers.host, method: req.method, body }));
      });
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    httpPort = (httpServer.address() as AddressInfo).port;

    // Bind IPv6 loopback server if host supports ::1
    try {
      const s6 = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ipv6: true, host: req.headers.host }));
      });
      await new Promise<void>((resolve, reject) => {
        s6.once('error', reject);
        s6.listen(0, '::1', () => resolve());
      });
      ipv6Server = s6;
      ipv6Port = (s6.address() as AddressInfo).port;
    } catch {
      ipv6Server = null;
      ipv6Port = null;
    }

    const { key, cert } = generateSelfSignedCert('hb.internal');
    httpsCertPem = cert;
    httpsServer = https.createServer({ key, cert }, (req, res) => {
      const tlsSocket = req.socket as TLSSocket;
      lastTlsServername = tlsSocket.servername || undefined;
      lastHttpsHost = req.headers.host;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, sni: lastTlsServername, host: req.headers.host }));
    });
    await new Promise<void>((resolve) => httpsServer.listen(0, '127.0.0.1', resolve));
    httpsPort = (httpsServer.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    if (ipv6Server) {
      await new Promise<void>((resolve) => ipv6Server!.close(() => resolve()));
    }
    await new Promise<void>((resolve) => httpsServer.close(() => resolve()));
  });

  it('connects to legal loopback IP, IPv6, and domain with both autoSelectFamily=true (all:true) and false (single)', async () => {
    httpHits = [];
    for (const autoSelectFamily of [true, false]) {
      const pinned = createHertzBeatPinnedFetch({
        origin: `http://hb.internal:${httpPort}`,
        selfPorts: [3000, 28888],
        lookup: async () => [{ address: '127.0.0.1' }],
        connect: { autoSelectFamily },
      });
      try {
        const res = await pinned.fetch(new URL('/api/summary', `http://hb.internal:${httpPort}`));
        expect(res.status).toBe(200);
        const data = await res.json() as { ok: boolean; host: string };
        expect(data).toMatchObject({ ok: true, host: `hb.internal:${httpPort}` });
      } finally {
        await pinned.close();
      }
      expect(pinned.dispatcher.closed).toBe(true);
      expect(pinned.dispatcher.destroyed).toBe(true);
    }

    // Direct IPv4 literal and global Request object
    const ipPinned = createHertzBeatPinnedFetch({
      origin: `http://127.0.0.1:${httpPort}`,
      selfPorts: [3000, 28888],
    });
    try {
      const req = new Request(`http://127.0.0.1:${httpPort}/api/post`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ping: 1 }),
      });
      const res = await ipPinned.fetch(req);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, method: 'POST', body: '{"ping":1}' });
    } finally {
      await ipPinned.close();
    }

    // IPv6 loopback literal when supported
    if (ipv6Port !== null) {
      const v6Pinned = createHertzBeatPinnedFetch({
        origin: `http://[::1]:${ipv6Port}`,
        selfPorts: [3000, 28888],
      });
      try {
        const res = await v6Pinned.fetch(`http://[::1]:${ipv6Port}/api/summary`);
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ ok: true, ipv6: true });
      } finally {
        await v6Pinned.close();
      }
    }
  });

  it('blocks DNS rebinding on second connection when DNS switches from legal IP to 169.254.169.254', async () => {
    httpHits = [];
    let callCount = 0;
    const pinned = createHertzBeatPinnedFetch({
      origin: `http://rebind.internal:${httpPort}`,
      selfPorts: [3000, 28888],
      lookup: async () => {
        callCount += 1;
        return callCount === 1
          ? [{ address: '127.0.0.1' }]
          : [{ address: '169.254.169.254' }];
      },
    });
    try {
      // Request 1 succeeds; server responds with Connection: close so request 2 opens a new TCP socket.
      const res1 = await pinned.fetch(`http://rebind.internal:${httpPort}/close-after`);
      expect(res1.status).toBe(200);
      expect(await res1.json()).toMatchObject({ ok: true, host: `rebind.internal:${httpPort}` });

      // Request 2 sees rebound metadata IP and fails closed before dialing.
      let caught: unknown;
      try {
        await pinned.fetch(`http://rebind.internal:${httpPort}/api/summary`);
      } catch (err) {
        caught = err;
      }
      expect(findHertzBeatOriginPolicyError(caught)?.code).toBe('HERTZBEAT_ORIGIN_DENIED');
      expect(callCount).toBe(2);
      expect(httpHits).toHaveLength(1);
    } finally {
      await pinned.close();
    }
  });

  it('blocks multi-record bypass, IPv4-mapped IPv6 literals, self-port loopback, DNS timeout, and origin mismatch before dialing', async () => {
    httpHits = [];

    // Multi-record DNS mixing legal loopback + metadata IP
    const mixed = createHertzBeatPinnedFetch({
      origin: `http://mixed.internal:${httpPort}`,
      selfPorts: [3000],
      lookup: async () => [{ address: '127.0.0.1' }, { address: '169.254.169.254' }],
    });
    try {
      let err: unknown;
      try { await mixed.fetch(`http://mixed.internal:${httpPort}/api`); } catch (e) { err = e; }
      expect(findHertzBeatOriginPolicyError(err)?.code).toBe('HERTZBEAT_ORIGIN_DENIED');
    } finally {
      await mixed.close();
    }

    // Direct IP literal hitting Slide self port (Node net.connect skips lookup for IP literals!)
    const selfPortLiteral = createHertzBeatPinnedFetch({
      origin: `http://127.0.0.1:${httpPort}`,
      selfPorts: [httpPort],
    });
    try {
      let err: unknown;
      try { await selfPortLiteral.fetch(`http://127.0.0.1:${httpPort}/api`); } catch (e) { err = e; }
      expect(findHertzBeatOriginPolicyError(err)?.code).toBe('HERTZBEAT_ORIGIN_DENIED');
    } finally {
      await selfPortLiteral.close();
    }

    // Domain resolving to loopback on Slide self port
    const selfPortDomain = createHertzBeatPinnedFetch({
      origin: `http://self.internal:${httpPort}`,
      selfPorts: [httpPort],
      lookup: async () => [{ address: '127.0.0.1' }],
    });
    try {
      let err: unknown;
      try { await selfPortDomain.fetch(`http://self.internal:${httpPort}/api`); } catch (e) { err = e; }
      expect(findHertzBeatOriginPolicyError(err)?.code).toBe('HERTZBEAT_ORIGIN_DENIED');
    } finally {
      await selfPortDomain.close();
    }

    // IPv4-mapped IPv6 literal URL
    const mappedLiteral = createHertzBeatPinnedFetch({
      origin: `http://[::ffff:127.0.0.1]:${httpPort}`,
      selfPorts: [3000],
    });
    try {
      let err: unknown;
      try { await mappedLiteral.fetch(`http://[::ffff:127.0.0.1]:${httpPort}/api`); } catch (e) { err = e; }
      expect(findHertzBeatOriginPolicyError(err)?.code).toBe('HERTZBEAT_ORIGIN_DENIED');
    } finally {
      await mappedLiteral.close();
    }

    // DNS timeout over real pinned fetch
    const slowDns = createHertzBeatPinnedFetch({
      origin: `http://slow.internal:${httpPort}`,
      selfPorts: [3000],
      dnsTimeoutMs: 40,
      lookup: () => new Promise(() => {}),
    });
    try {
      let err: unknown;
      try { await slowDns.fetch(`http://slow.internal:${httpPort}/api`); } catch (e) { err = e; }
      expect(findHertzBeatOriginPolicyError(err)?.code).toBe('HERTZBEAT_ORIGIN_DNS_FAILED');
    } finally {
      await slowDns.close();
    }

    // Origin pinning rejects cross-origin requests fail-closed
    const originPinned = createHertzBeatPinnedFetch({
      origin: `http://hb.internal:${httpPort}`,
      selfPorts: [3000],
      lookup: async () => [{ address: '127.0.0.1' }],
    });
    try {
      let err: unknown;
      try { await originPinned.fetch(`http://127.0.0.1:${httpPort}/api`); } catch (e) { err = e; }
      expect(findHertzBeatOriginPolicyError(err)?.code).toBe('HERTZBEAT_ORIGIN_DENIED');
    } finally {
      await originPinned.close();
    }

    // Zero HTTP requests reached the server across all blocked cases
    expect(httpHits).toHaveLength(0);
  });

  it('rejects HTTP 302 redirects even if caller requests redirect: follow', async () => {
    httpHits = [];
    const pinned = createHertzBeatPinnedFetch({
      origin: `http://127.0.0.1:${httpPort}`,
      selfPorts: [3000],
    });
    try {
      await expect(
        pinned.fetch(`http://127.0.0.1:${httpPort}/redirect-metadata`, { redirect: 'follow' }),
      ).rejects.toThrow();
      await expect(
        pinned.fetch(`http://127.0.0.1:${httpPort}/redirect-local`, { redirect: 'follow' }),
      ).rejects.toThrow();
      expect(httpHits.map((h) => h.url)).toEqual(['/redirect-metadata', '/redirect-local']);
    } finally {
      await pinned.close();
    }
  });

  it('preserves HTTPS TLS SNI, Host header, and strict certificate hostname verification', async () => {
    lastTlsServername = undefined;
    lastHttpsHost = undefined;

    const validTls = createHertzBeatPinnedFetch({
      origin: `https://hb.internal:${httpsPort}`,
      selfPorts: [3000],
      lookup: async () => [{ address: '127.0.0.1' }],
      connect: { ca: httpsCertPem },
    });
    try {
      const res = await validTls.fetch(`https://hb.internal:${httpsPort}/api/summary`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        ok: true,
        sni: 'hb.internal',
        host: `hb.internal:${httpsPort}`,
      });
      expect(lastTlsServername).toBe('hb.internal');
      expect(lastHttpsHost).toBe(`hb.internal:${httpsPort}`);
    } finally {
      await validTls.close();
    }

    // Mismatched hostname against the same cert must fail TLS hostname verification.
    const wrongHostTls = createHertzBeatPinnedFetch({
      origin: `https://wrong.internal:${httpsPort}`,
      selfPorts: [3000],
      lookup: async () => [{ address: '127.0.0.1' }],
      connect: { ca: httpsCertPem },
    });
    try {
      let tlsError: unknown;
      try {
        await wrongHostTls.fetch(`https://wrong.internal:${httpsPort}/api/summary`);
      } catch (err) {
        tlsError = err;
      }
      expect(tlsError).toBeInstanceOf(Error);
      const causeCode = (tlsError as { cause?: { code?: string } })?.cause?.code;
      expect(causeCode).toBe('ERR_TLS_CERT_ALTNAME_INVALID');
    } finally {
      await wrongHostTls.close();
    }
  });

  it('closes and destroys the undici dispatcher idempotently without leaking', async () => {
    const pinned = createHertzBeatPinnedFetch({
      origin: `http://127.0.0.1:${httpPort}`,
      selfPorts: [3000],
    });
    const res = await pinned.fetch(`http://127.0.0.1:${httpPort}/api/summary`);
    expect(res.status).toBe(200);
    await res.text();
    expect(pinned.dispatcher.closed).toBe(false);

    await Promise.all([pinned.close(), pinned.close()]);
    expect(pinned.dispatcher.closed).toBe(true);
    expect(pinned.dispatcher.destroyed).toBe(true);

    const pinned2 = createHertzBeatPinnedFetch({
      origin: `http://127.0.0.1:${httpPort}`,
      selfPorts: [3000],
    });
    await pinned2.destroy();
    expect(pinned2.dispatcher.destroyed).toBe(true);
  });
});
