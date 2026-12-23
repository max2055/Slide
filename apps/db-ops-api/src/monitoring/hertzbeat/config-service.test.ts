import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../../auth/actor-context.js';
import { auditLogManager } from '../../audit/audit-log.js';
import { registerHttpSecurity } from '../../security/http-security.js';
import { registerHertzBeatConfigRoutes } from './config-routes.js';
import {
  HERTZBEAT_CONFIG_KEY,
  HISTORICAL_SOURCE_ID_TABLES,
  HertzBeatConfigError,
  HertzBeatConfigService,
  authorizeHertzBeatOrigin,
  normalizeHertzBeatUiOrigin,
  validateAllowedMonitorHosts,
  type HertzBeatConfigExecutor,
} from './config-service.js';

const TEST_KEY_A = 'a'.repeat(64);
const TEST_KEY_B = 'b'.repeat(64);

function createMemoryExecutor(opts: {
  hasHistorical?: boolean;
  failHistorical?: boolean;
  populatedTables?: ReadonlySet<string>;
} = {}) {
  const store = new Map<string, string>();
  const historicalQueries: string[] = [];
  const executor: HertzBeatConfigExecutor = {
    async execute(sql: string, values: unknown[] = []) {
      if (sql.includes('SELECT config_value FROM system_config')) {
        const key = String(values[0]);
        return [store.has(key) ? [{ config_value: store.get(key) }] : []];
      }
      if (sql.includes('AS has_rows')) {
        historicalQueries.push(sql);
        if (opts.failHistorical) throw new Error('ER_LOCK_WAIT_TIMEOUT');
        if (opts.populatedTables) {
          const hit = [...opts.populatedTables].some((t) => sql.includes(`FROM ${t} LIMIT 1`));
          return [[{ has_rows: hit ? 1 : 0 }]];
        }
        return [[{ has_rows: opts.hasHistorical ? 1 : 0 }]];
      }
      if (sql.includes('INSERT INTO system_config')) {
        store.set(String(values[0]), String(values[1]));
        return [{ affectedRows: 1 }];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
  return { executor, store, historicalQueries };
}

function makeResponse(status: number, body: unknown): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('authorizeHertzBeatOrigin & validators', () => {
  it('allows intranet RFC1918 and non-self loopback origins', async () => {
    expect(await authorizeHertzBeatOrigin('http://127.0.0.1:1157', { selfPorts: [3000, 28888] }))
      .toBe('http://127.0.0.1:1157');
    expect(await authorizeHertzBeatOrigin('http://10.20.30.40:1157', { selfPorts: [3000] }))
      .toBe('http://10.20.30.40:1157');
    expect(await authorizeHertzBeatOrigin('https://hb.internal', {
      selfPorts: [3000],
      lookup: async () => [{ address: '192.168.1.50' }],
    })).toBe('https://hb.internal');
  });

  it('rejects self-loopback ports, metadata CIDRs, IPv4-mapped IPv6, and malformed origins', async () => {
    await expect(authorizeHertzBeatOrigin('http://127.0.0.1:3000', { selfPorts: [3000, 28888] }))
      .rejects.toThrow('HERTZBEAT_ORIGIN_DENIED');
    await expect(authorizeHertzBeatOrigin('http://localhost:28888', {
      selfPorts: [3000, 28888],
      lookup: async () => [{ address: '127.0.0.1' }],
    })).rejects.toThrow('HERTZBEAT_ORIGIN_DENIED');
    await expect(authorizeHertzBeatOrigin('http://169.254.169.254', { selfPorts: [3000] }))
      .rejects.toThrow('HERTZBEAT_ORIGIN_DENIED');
    await expect(authorizeHertzBeatOrigin('http://metadata.google.internal', {
      selfPorts: [3000],
      lookup: async () => [{ address: '10.0.0.1' }],
    })).rejects.toThrow('HERTZBEAT_ORIGIN_DENIED');
    await expect(authorizeHertzBeatOrigin('http://rebind.internal:1157', {
      selfPorts: [3000],
      lookup: async () => [{ address: '10.0.0.1' }, { address: '169.254.169.254' }],
    })).rejects.toThrow('HERTZBEAT_ORIGIN_DENIED');
    await expect(authorizeHertzBeatOrigin('http://mapped.internal:1157', {
      selfPorts: [3000],
      lookup: async () => [{ address: '::ffff:127.0.0.1' }],
    })).rejects.toThrow('HERTZBEAT_ORIGIN_DENIED');
    await expect(authorizeHertzBeatOrigin('http://127.0.0.1:1157/api')).rejects.toThrow('HERTZBEAT_ORIGIN_INVALID');
    const userinfoOrigin = ['http://', 'u', ':', 'p', '@127.0.0.1:1157'].join('');
    await expect(authorizeHertzBeatOrigin(userinfoOrigin)).rejects.toThrow('HERTZBEAT_ORIGIN_INVALID');
    await expect(authorizeHertzBeatOrigin('javascript:alert(1)')).rejects.toThrow('HERTZBEAT_ORIGIN_INVALID');
  });

  it('times out hung DNS lookups after 5s', async () => {
    vi.useFakeTimers();
    try {
      const pending = authorizeHertzBeatOrigin('http://slow.internal:1157', {
        selfPorts: [3000],
        lookup: () => new Promise(() => {}),
      });
      const assertion = expect(pending).rejects.toThrow('HERTZBEAT_ORIGIN_DNS_FAILED');
      await vi.advanceTimersByTimeAsync(5_001);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it('validates uiOrigin and allowedMonitorHosts', () => {
    expect(normalizeHertzBeatUiOrigin('')).toBeNull();
    expect(normalizeHertzBeatUiOrigin('http://localhost:1157')).toBe('http://localhost:1157');
    expect(() => normalizeHertzBeatUiOrigin('javascript:alert(1)')).toThrow('HERTZBEAT_UI_ORIGIN_INVALID');
    expect(() => normalizeHertzBeatUiOrigin('http://localhost:1157/monitors')).toThrow('HERTZBEAT_UI_ORIGIN_INVALID');

    expect(validateAllowedMonitorHosts(['Host.Docker.Internal', 'host.docker.internal', '  ']))
      .toEqual(['host.docker.internal']);
    expect(() => validateAllowedMonitorHosts(['127.0.0.1'])).toThrow('HERTZBEAT_ALLOWED_HOSTS_INVALID');
    expect(() => validateAllowedMonitorHosts(['localhost'])).toThrow('HERTZBEAT_ALLOWED_HOSTS_INVALID');
    expect(() => validateAllowedMonitorHosts(['sub.localhost'])).toThrow('HERTZBEAT_ALLOWED_HOSTS_INVALID');
    expect(() => validateAllowedMonitorHosts(['metadata.google.internal'])).toThrow('HERTZBEAT_ALLOWED_HOSTS_INVALID');
    expect(() => validateAllowedMonitorHosts(['host:1157'])).toThrow('HERTZBEAT_ALLOWED_HOSTS_INVALID');
    expect(() => validateAllowedMonitorHosts(Array.from({ length: 33 }, (_, i) => `h${i}.internal`)))
      .toThrow('HERTZBEAT_ALLOWED_HOSTS_INVALID');
  });

  // PR 1 independent review P1-2 & P1-3 regressions
  it('rejects non-canonical IPv4 literals in allowedMonitorHosts and trailing-dot / *.localhost origins', async () => {
    for (const badHost of [
      '0x7f000001',
      '2130706433',
      '2852039166',
      '0177.0.0.1',
      '0251.0376.0251.0376',
      '127.1',
      '0xa9.0xfe.0xa9.0xfe',
      '0',
      '0177.0.0.09',
      'sub.metadata.google.internal',
    ]) {
      expect(() => validateAllowedMonitorHosts([badHost]), badHost).toThrow('HERTZBEAT_ALLOWED_HOSTS_INVALID');
    }

    const rfc1918 = async () => [{ address: '10.0.0.1' }];
    for (const deniedOrigin of [
      'http://metadata.google.internal.',
      'http://metadata.goog.',
      'http://instance-data.',
      'http://metadata.',
      'http://localhost.:3000',
      'http://api.localhost:3000',
    ]) {
      await expect(authorizeHertzBeatOrigin(deniedOrigin, { selfPorts: [3000], lookup: rfc1918 }), deniedOrigin)
        .rejects.toThrow('HERTZBEAT_ORIGIN_DENIED');
    }
    const emptyUserinfo = ['http://', '@127.0.0.1:1157'].join('');
    await expect(authorizeHertzBeatOrigin(emptyUserinfo)).rejects.toThrow('HERTZBEAT_ORIGIN_INVALID');
    expect(() => normalizeHertzBeatUiOrigin(emptyUserinfo)).toThrow('HERTZBEAT_UI_ORIGIN_INVALID');
    await expect(authorizeHertzBeatOrigin('http://127.0.0.1:\t1157')).rejects.toThrow('HERTZBEAT_ORIGIN_INVALID');
  });
});

describe('HertzBeatConfigService', () => {
  beforeEach(() => {
    vi.stubEnv('ENCRYPTION_KEY', TEST_KEY_A);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('ignores legacy .env variables and defaults sourceId to default when unconfigured', async () => {
    const { executor } = createMemoryExecutor({ hasHistorical: true });
    const service = new HertzBeatConfigService(() => executor, () => ({
      SLIDE_HERTZBEAT_SOURCE_ID: 'hertzbeat-local-final',
      SLIDE_HERTZBEAT_READ_ORIGIN: 'http://127.0.0.1:3268',
      SLIDE_HERTZBEAT_READ_TOKEN: 'dummy-token',
    }));
    const pub = await service.getPublic();
    expect(pub.sourceId).toBe('default');
    expect(pub.hasHistoricalEvents).toBe(true);
    expect(pub.enabled).toBe(false);
  });

  it('encrypts secrets, binds them to apiOrigin, and drops them when apiOrigin changes', async () => {
    const { executor, store } = createMemoryExecutor();
    let invalidated = 0;
    const service = new HertzBeatConfigService(() => executor, () => ({}), Date.now, { selfPorts: [3000] });
    service.onChange(() => { invalidated++; });

    const secret = 'hb-secret-12345';
    const initial = await service.save({
      enabled: true,
      sourceId: 'hb-main',
      apiOrigin: 'http://127.0.0.1:1157',
      authMode: 'password',
      username: 'admin',
      password: secret,
    }, 1);
    expect(invalidated).toBe(1);
    expect(initial.config.hasPassword).toBe(true);
    expect(initial.config.passwordUnusable).toBe(false);
    expect(JSON.stringify(initial.config)).not.toContain(secret);
    expect(store.get(HERTZBEAT_CONFIG_KEY)).not.toContain(secret);
    expect(initial.changedFields).toContain('password');

    // Same-origin update omitting password preserves ciphertext
    const same = await service.save({
      enabled: true,
      apiOrigin: 'http://127.0.0.1:1157',
      uiOrigin: 'http://localhost:1157',
      authMode: 'password',
      username: 'admin',
    }, 1);
    expect(same.config.hasPassword).toBe(true);
    expect(same.changedFields).toEqual(['uiOrigin']);

    // Changing apiOrigin while enabled without re-entering password is rejected
    await expect(service.save({
      enabled: true,
      apiOrigin: 'http://10.0.0.99:1157',
      authMode: 'password',
      username: 'admin',
    }, 1)).rejects.toThrow('CREDENTIAL_REENTRY_REQUIRED');

    // Changing apiOrigin while disabled drops old ciphertext so it cannot be exfiltrated later
    const disabledMove = await service.save({
      enabled: false,
      apiOrigin: 'http://10.0.0.99:1157',
    }, 1);
    expect(disabledMove.config.hasPassword).toBe(false);
    expect(disabledMove.changedFields).toEqual(expect.arrayContaining(['enabled', 'apiOrigin', 'password']));
  });

  it('does not report spurious password/token changes on initial disabled save without secrets', async () => {
    const { executor } = createMemoryExecutor();
    const service = new HertzBeatConfigService(() => executor, () => ({}), Date.now, { selfPorts: [3000] });
    const res = await service.save({ enabled: false, apiOrigin: '' }, 1);
    expect(res.changedFields).not.toContain('password');
    expect(res.changedFields).not.toContain('token');
  });

  it('degrades gracefully on ENCRYPTION_KEY rotation and allows overwrite', async () => {
    const { executor } = createMemoryExecutor();
    const service = new HertzBeatConfigService(() => executor, () => ({}), Date.now, { selfPorts: [3000] });
    const valA = 'fixture-old-val';
    const valB = 'fixture-new-val';
    await service.save({
      enabled: true,
      apiOrigin: 'http://127.0.0.1:1157',
      authMode: 'password',
      username: 'admin',
      password: valA,
    }, 1);

    vi.stubEnv('ENCRYPTION_KEY', TEST_KEY_B);
    service.invalidate();
    const pub = await service.getPublic();
    expect(pub.hasPassword).toBe(true);
    expect(pub.passwordUnusable).toBe(true);

    await expect(service.save({
      enabled: true,
      apiOrigin: 'http://127.0.0.1:1157',
      authMode: 'password',
      username: 'admin',
    }, 1)).rejects.toThrow('CREDENTIAL_REENTRY_REQUIRED');

    const recovered = await service.save({
      enabled: true,
      apiOrigin: 'http://127.0.0.1:1157',
      authMode: 'password',
      username: 'admin',
      password: valB,
    }, 1);
    expect(recovered.config.passwordUnusable).toBe(false);
  });

  it('blocks testConnection from reusing stored secret against a different apiOrigin', async () => {
    const { executor } = createMemoryExecutor();
    const service = new HertzBeatConfigService(() => executor, () => ({}), Date.now, { selfPorts: [3000] });
    const valC = 'fixture-saved-val';
    await service.save({
      enabled: true,
      apiOrigin: 'http://127.0.0.1:1157',
      authMode: 'password',
      username: 'admin',
      password: valC,
    }, 1);

    const fakeFetch = vi.fn<typeof fetch>();
    await expect(service.testConnection({
      apiOrigin: 'http://10.0.0.200:9999',
      authMode: 'password',
      username: 'admin',
    }, fakeFetch)).rejects.toThrow('CREDENTIAL_REENTRY_REQUIRED');
    expect(fakeFetch).not.toHaveBeenCalled();

    // Same origin succeeds using stored password
    fakeFetch
      .mockResolvedValueOnce(makeResponse(200, { code: 0, data: { token: 'jwt-1' } }))
      .mockResolvedValueOnce(makeResponse(200, { code: 0, data: { apps: [{ app: 'mysql', size: 3 }, { app: 'linux', size: 2 }] } }))
      .mockResolvedValueOnce(makeResponse(200, { code: 0, data: { available: true } }));
    const ok = await service.testConnection({
      apiOrigin: 'http://127.0.0.1:1157',
      authMode: 'password',
      username: 'admin',
    }, fakeFetch);
    expect(ok).toMatchObject({ ok: true, totalMonitors: 5, appsCount: 2, warehouseAvailable: true });

    // 401/403 returns HERTZBEAT_AUTH_FAILED without throwing
    fakeFetch.mockResolvedValueOnce(makeResponse(401, { msg: 'bad' }));
    const bad = await service.testConnection({
      apiOrigin: 'http://127.0.0.1:1157',
      authMode: 'password',
      username: 'admin',
      password: 'wrong',
    }, fakeFetch);
    expect(bad).toMatchObject({ ok: false, errorCode: 'HERTZBEAT_AUTH_FAILED' });
  });

  it('treats empty HertzBeat /api/summary { apps: null } as 0 monitors and rejects malformed summary shapes (#1276)', async () => {
    const { executor } = createMemoryExecutor();
    const service = new HertzBeatConfigService(() => executor, () => ({}), Date.now, { selfPorts: [3000] });
    const fakeFetch = vi.fn<typeof fetch>();
    const emptyCred = 'fixture-empty-val';
    const badCred = 'fixture-bad-val';

    fakeFetch
      .mockResolvedValueOnce(makeResponse(200, { code: 0, data: { token: 'jwt-empty' } }))
      .mockResolvedValueOnce(makeResponse(200, { code: 0, data: { apps: null } }))
      .mockResolvedValueOnce(makeResponse(200, { code: 0, data: { available: true } }));
    const emptyOk = await service.testConnection({
      apiOrigin: 'http://127.0.0.1:1157',
      authMode: 'password',
      username: 'admin',
      password: emptyCred,
    }, fakeFetch);
    expect(emptyOk).toMatchObject({ ok: true, totalMonitors: 0, appsCount: 0, warehouseAvailable: true });

    for (const invalidBody of [
      { code: 0, data: null },
      { code: 0, data: {} },
      { code: 0, data: [] },
      { code: 0, data: { apps: 'invalid' } },
      { code: 0, data: { apps: 123 } },
      { code: 0, data: { apps: {} } },
      { code: 1, data: { apps: null } },
    ]) {
      fakeFetch.mockReset();
      fakeFetch
        .mockResolvedValueOnce(makeResponse(200, { code: 0, data: { token: 'jwt-bad' } }))
        .mockResolvedValueOnce(makeResponse(200, invalidBody));
      const res = await service.testConnection({
        apiOrigin: 'http://127.0.0.1:1157',
        authMode: 'password',
        username: 'admin',
        password: badCred,
      }, fakeFetch);
      expect(res).toMatchObject({ ok: false, errorCode: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' });
    }
  });

  // PR 1 independent review P1-1, P1-2 (parseStored), P1-5, P2-4 regressions
  it('checks all historical source_id tables and fails closed on probe errors (P1-1)', async () => {
    for (const table of HISTORICAL_SOURCE_ID_TABLES) {
      const { executor } = createMemoryExecutor({ populatedTables: new Set([table]) });
      const svc = new HertzBeatConfigService(() => executor, () => ({}), Date.now, { selfPorts: [3000] });
      expect((await svc.getPublic()).hasHistoricalEvents, table).toBe(true);
    }

    const { executor: failExec } = createMemoryExecutor({ failHistorical: true });
    const failSvc = new HertzBeatConfigService(() => failExec, () => ({}), Date.now, { selfPorts: [3000] });
    await expect(failSvc.getPublic()).rejects.toThrow('HERTZBEAT_CONFIG_UNAVAILABLE');

    // Post-commit save fails closed to true instead of returning 503 after write succeeded
    const saved = await failSvc.save({ enabled: false, apiOrigin: '' }, 1);
    expect(saved.config.hasHistoricalEvents).toBe(true);
  });

  it('filters disallowed hosts from stored JSON and rejects empty/null sourceId or authMode', async () => {
    const { executor, store } = createMemoryExecutor();
    store.set(HERTZBEAT_CONFIG_KEY, JSON.stringify({
      enabled: false,
      sourceId: 'hb-keep',
      apiOrigin: '',
      uiOrigin: null,
      authMode: 'password',
      username: '',
      passwordEncrypted: null,
      tokenEncrypted: null,
      allowedMonitorHosts: ['host.docker.internal', '0x7f000001', '127.0.0.1', 'localhost'],
    }));
    const svc = new HertzBeatConfigService(() => executor, () => ({}), Date.now, { selfPorts: [3000] });
    expect((await svc.getPublic()).allowedMonitorHosts).toEqual(['host.docker.internal']);
    await expect(svc.save({ sourceId: '' }, 1)).rejects.toThrow('HERTZBEAT_SOURCE_ID_INVALID');
    await expect(svc.save({ sourceId: null as unknown as string }, 1)).rejects.toThrow('HERTZBEAT_SOURCE_ID_INVALID');
    await expect(svc.save({ authMode: null as unknown as 'password' }, 1)).rejects.toThrow('HERTZBEAT_AUTH_INVALID');
  });

  it('rejects oversized, whitespace, or control-char credentials in testConnection before calling fetch (P1-5)', async () => {
    const { executor } = createMemoryExecutor();
    const svc = new HertzBeatConfigService(() => executor, () => ({}), Date.now, { selfPorts: [3000] });
    const fakeFetch = vi.fn<typeof fetch>();
    const tooLong = 'x'.repeat(513);
    const tooLongTok = 't'.repeat(8193);
    const withSpace = 'partA partB';
    const withCrlf = 'partA\r\nX-Test: 1';
    for (const payload of [
      { apiOrigin: 'http://127.0.0.1:1157', authMode: 'password', username: 'admin', password: tooLong },
      { apiOrigin: 'http://127.0.0.1:1157', authMode: 'password', username: 'admin', password: withCrlf },
      { apiOrigin: 'http://127.0.0.1:1157', authMode: 'token', token: withSpace },
      { apiOrigin: 'http://127.0.0.1:1157', authMode: 'token', token: withCrlf },
      { apiOrigin: 'http://127.0.0.1:1157', authMode: 'token', token: tooLongTok },
      { apiOrigin: 'http://127.0.0.1:1157', authMode: null },
    ]) {
      await expect(svc.testConnection(payload, fakeFetch)).rejects.toThrow('HERTZBEAT_AUTH_INVALID');
    }
    expect(fakeFetch).not.toHaveBeenCalled();
  });

  it('pins testConnection through undici and blocks DNS rebinding without leaking credentials (#1237)', async () => {
    let hits = 0;
    let forceClose = false;
    const server = http.createServer((req, res) => {
      hits += 1;
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (forceClose) headers.connection = 'close';
      if (req.url === '/api/account/auth/form') {
        res.writeHead(200, headers);
        res.end(JSON.stringify({ code: 0, data: { token: 'hb-jwt-1' } }));
        return;
      }
      if (req.url === '/api/summary') {
        res.writeHead(200, headers);
        res.end(JSON.stringify({ code: 0, data: { apps: [{ app: 'mysql', size: 4 }] } }));
        return;
      }
      if (req.url === '/api/warehouse/storage/status') {
        res.writeHead(200, headers);
        res.end(JSON.stringify({ code: 0, data: { available: true } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    try {
      // 1. Happy path through real pinned undici fetch against loopback server
      const { executor } = createMemoryExecutor();
      const happySvc = new HertzBeatConfigService(() => executor, () => ({}), Date.now, {
        selfPorts: [3000, 28888],
        lookup: async () => [{ address: '127.0.0.1' }],
      });
      const fixtureCred = 'fixture-val-happy';
      const ok = await happySvc.testConnection({
        apiOrigin: `http://hb.internal:${port}`,
        authMode: 'password',
        username: 'admin',
        password: fixtureCred,
      });
      expect(ok).toMatchObject({ ok: true, totalMonitors: 4, appsCount: 1, warehouseAvailable: true });
      expect(hits).toBe(3);

      // 2. DNS rebinding between authorizeHertzBeatOrigin (1st lookup) and login connect (2nd lookup)
      hits = 0;
      let rebindCalls = 0;
      const rebindCred = 'fixture-val-rebind-1237';
      const rebindSvc = new HertzBeatConfigService(() => executor, () => ({}), Date.now, {
        selfPorts: [3000, 28888],
        lookup: async () => {
          rebindCalls += 1;
          return rebindCalls === 1 ? [{ address: '127.0.0.1' }] : [{ address: '169.254.169.254' }];
        },
      });
      let caught: unknown;
      try {
        await rebindSvc.testConnection({
          apiOrigin: `http://rebind.internal:${port}`,
          authMode: 'password',
          username: 'admin',
          password: rebindCred,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(HertzBeatConfigError);
      expect((caught as HertzBeatConfigError).code).toBe('HERTZBEAT_ORIGIN_DENIED');
      expect(String(caught)).not.toContain(rebindCred);
      expect(hits).toBe(0);
      expect(rebindCalls).toBe(2);

      // 3. DNS rebinding between /api/summary and /api/warehouse/storage/status must NOT degrade to ok: true
      hits = 0;
      forceClose = true;
      let midRebindCalls = 0;
      const midRebindTok = 'fixture-tok-mid-1237';
      const midRebindSvc = new HertzBeatConfigService(() => executor, () => ({}), Date.now, {
        selfPorts: [3000, 28888],
        lookup: async () => {
          midRebindCalls += 1;
          // 1: authorizeHertzBeatOrigin, 2: /api/summary, 3: /api/warehouse/storage/status -> metadata IP
          return midRebindCalls <= 2 ? [{ address: '127.0.0.1' }] : [{ address: '169.254.169.254' }];
        },
      });
      await expect(midRebindSvc.testConnection({
        apiOrigin: `http://midrebind.internal:${port}`,
        authMode: 'token',
        token: midRebindTok,
      })).rejects.toThrow('HERTZBEAT_ORIGIN_DENIED');
      expect(hits).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('registerHertzBeatConfigRoutes', () => {
  beforeEach(() => {
    vi.stubEnv('ENCRYPTION_KEY', TEST_KEY_A);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  async function buildApp(actor: ActorContext) {
    const { executor } = createMemoryExecutor();
    const service = new HertzBeatConfigService(() => executor, () => ({}), Date.now, { selfPorts: [3000] });
    const app = Fastify();
    registerHertzBeatConfigRoutes(app, async (req) => { (req as any).user = actor; }, service);
    return app;
  }

  const baseActor = (overrides: Partial<ActorContext>): ActorContext => ({
    userId: 7,
    username: 'ops',
    roles: ['operator'],
    permissions: [],
    sessionVersion: 1,
    instanceScopes: {},
    requestId: 'req-1',
    principalKind: 'user',
    ...overrides,
  });

  it('rejects service actors and enforces config:view / config:manage / admin:* permissions', async () => {
    const svcApp = await buildApp(baseActor({ principalKind: 'service', permissions: ['*'] }));
    expect((await svcApp.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/config' })).statusCode).toBe(403);
    expect((await svcApp.inject({ method: 'PUT', url: '/api/monitoring/hertzbeat/config', payload: {} })).statusCode).toBe(403);
    expect((await svcApp.inject({ method: 'POST', url: '/api/monitoring/hertzbeat/config/test', payload: {} })).statusCode).toBe(403);
    await svcApp.close();

    const viewerApp = await buildApp(baseActor({ permissions: ['config:view'] }));
    const getRes = await viewerApp.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/config' });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.headers['cache-control']).toBe('private, no-store');
    expect((await viewerApp.inject({ method: 'PUT', url: '/api/monitoring/hertzbeat/config', payload: {} })).statusCode).toBe(403);
    expect((await viewerApp.inject({ method: 'POST', url: '/api/monitoring/hertzbeat/config/test', payload: {} })).statusCode).toBe(403);
    await viewerApp.close();

    const auditSpy = vi.spyOn(auditLogManager, 'logConfigChange').mockResolvedValue(undefined as any);
    const adminWildApp = await buildApp(baseActor({ permissions: ['admin:*'] }));
    const secret = 'super-secret-value';
    const putRes = await adminWildApp.inject({
      method: 'PUT',
      url: '/api/monitoring/hertzbeat/config',
      payload: {
        enabled: true,
        apiOrigin: 'http://127.0.0.1:1157',
        authMode: 'token',
        token: secret,
      },
    });
    expect(putRes.statusCode).toBe(200);
    expect(putRes.body).not.toContain(secret);
    expect(auditSpy).toHaveBeenCalledOnce();
    expect(JSON.stringify(auditSpy.mock.calls[0][0])).not.toContain(secret);
    expect(auditSpy.mock.calls[0][0]).toMatchObject({
      configKey: HERTZBEAT_CONFIG_KEY,
      newValue: { changedFields: expect.arrayContaining(['enabled', 'apiOrigin', 'authMode', 'token']) },
    });
    await adminWildApp.close();
  });

  // PR 1 independent review P1-4 & P1-5 regressions
  it('preserves public 503 error codes behind registerHttpSecurity and rejects JSON null on /config/test', async () => {
    const testSpy = vi.fn();
    const app = Fastify();
    await registerHttpSecurity(app, { NODE_ENV: 'test' });
    registerHertzBeatConfigRoutes(
      app,
      async (req) => { (req as any).user = baseActor({ permissions: ['config:manage', 'config:view'] }); },
      {
        getPublic: async () => { throw new HertzBeatConfigError('HERTZBEAT_CONFIG_UNAVAILABLE', 503); },
        save: async () => { throw new HertzBeatConfigError('HERTZBEAT_ENCRYPTION_UNAVAILABLE', 503); },
        testConnection: testSpy,
      },
    );
    const auditSpy = vi.spyOn(auditLogManager, 'logConfigChange').mockResolvedValue(undefined as any);

    const getRes = await app.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/config' });
    expect(getRes.statusCode).toBe(503);
    expect(getRes.json()).toEqual({ error: 'HERTZBEAT_CONFIG_UNAVAILABLE' });

    const putRes = await app.inject({ method: 'PUT', url: '/api/monitoring/hertzbeat/config', payload: {} });
    expect(putRes.statusCode).toBe(503);
    expect(putRes.json()).toEqual({ error: 'HERTZBEAT_ENCRYPTION_UNAVAILABLE' });
    expect(auditSpy).toHaveBeenCalledOnce();

    // Explicit JSON null must not be coerced to {}
    testSpy.mockImplementationOnce(async (body: unknown) => {
      const real = new HertzBeatConfigService(() => createMemoryExecutor().executor);
      return real.testConnection(body);
    });
    const nullRes = await app.inject({
      method: 'POST',
      url: '/api/monitoring/hertzbeat/config/test',
      headers: { 'content-type': 'application/json' },
      payload: 'null',
    });
    expect(nullRes.statusCode).toBe(400);
    expect(nullRes.json()).toEqual({ error: 'HERTZBEAT_CONFIG_INVALID' });

    await app.close();
  });

  it('guards POST /api/monitoring/hertzbeat/sso-session and returns 200 without leaking tokens into audit logs', async () => {
    const auditSpy = vi.spyOn(auditLogManager, 'logConfigChange').mockResolvedValue(undefined as never);
    let currentActor: Record<string, unknown> = {
      userId: 7, username: 'ops', roles: ['operator'], permissions: ['instance:view'], instanceScopes: {}, sessionVersion: 1, requestId: 'r',
    };
    let runtimeValue: any = null;
    let runtimeError: Error | null = null;
    let configState: 'enabled' | 'disabled' | 'unusable' | 'absent' | 'error' = 'disabled';
    const app = Fastify();
    await registerHttpSecurity(app, { NODE_ENV: 'production', CORS_ORIGINS: 'https://slide.example.com' });
    registerHertzBeatConfigRoutes(
      app,
      async (req) => { (req as any).user = currentActor; },
      undefined,
      undefined,
      {
        resolve: async () => {
          if (runtimeError) throw runtimeError;
          return runtimeValue;
        },
        inspectConfigState: async () => configState,
      },
    );
    try {
      const path = '/api/monitoring/hertzbeat/sso-session';
      // 409 when disabled
      const resDisabled = await app.inject({ method: 'POST', url: path, payload: {} });
      expect(resDisabled.statusCode).toBe(409);
      expect(resDisabled.json()).toEqual({ error: 'HERTZBEAT_NOT_ENABLED' });
      expect(resDisabled.headers['cache-control']).toBe('private, no-store');

      // 503 when runtime resolution throws or inspectConfigState reports transient DB error
      runtimeError = new Error('db timeout');
      const resThrow = await app.inject({ method: 'POST', url: path, payload: {} });
      expect(resThrow.statusCode).toBe(503);
      expect(resThrow.json()).toEqual({ error: 'HERTZBEAT_CONFIG_UNAVAILABLE' });
      runtimeError = null;
      configState = 'error';
      const resStateErr = await app.inject({ method: 'POST', url: path, payload: {} });
      expect(resStateErr.statusCode).toBe(503);
      expect(resStateErr.json()).toEqual({ error: 'HERTZBEAT_CONFIG_UNAVAILABLE' });
      configState = 'enabled';

      // 409 when static token mode
      runtimeValue = { mode: 'db', sourceId: 's1', client: { origin: 'http://127.0.0.1:1157', authMode: 'token', hasSsoBridge: async () => true, createSsoSession: async () => ({ kind: 'not_found' }) } };
      expect((await app.inject({ method: 'POST', url: path, payload: {} })).json()).toEqual({ error: 'HERTZBEAT_SSO_PASSWORD_MODE_REQUIRED' });

      // 409 when bridge HTML missing
      runtimeValue = { mode: 'db', sourceId: 's1', client: { origin: 'http://127.0.0.1:1157', authMode: 'password', hasSsoBridge: async () => false, createSsoSession: vi.fn() } };
      expect((await app.inject({ method: 'POST', url: path, payload: {} })).json()).toEqual({ error: 'HERTZBEAT_SSO_BRIDGE_UNAVAILABLE' });
      expect(runtimeValue.client.createSsoSession).not.toHaveBeenCalled();

      // 502 preserved through registerHttpSecurity on upstream auth failure + failure audited
      runtimeValue = { mode: 'db', sourceId: 's1', client: { origin: 'http://127.0.0.1:1157', authMode: 'password', hasSsoBridge: async () => true, createSsoSession: async () => ({ kind: 'auth_failed' }) } };
      auditSpy.mockClear();
      const resAuthFail = await app.inject({ method: 'POST', url: path, payload: {} });
      expect(resAuthFail.statusCode).toBe(502);
      expect(resAuthFail.json()).toEqual({ error: 'HERTZBEAT_AUTH_FAILED' });
      expect(auditSpy).toHaveBeenCalledWith(expect.objectContaining({
        configKey: 'hertzbeat.sso_session',
        newValue: { issued: false, sourceId: 's1' },
        result: 'failure',
        errorMessage: 'HERTZBEAT_AUTH_FAILED',
      }));

      // 503 preserved through registerHttpSecurity on upstream unavailable + failure audited
      runtimeValue = { mode: 'db', sourceId: 's1', client: { origin: 'http://127.0.0.1:1157', authMode: 'password', hasSsoBridge: async () => true, createSsoSession: async () => ({ kind: 'upstream_unavailable', reason: 'HTTP_503' }) } };
      auditSpy.mockClear();
      const resUpstream = await app.inject({ method: 'POST', url: path, payload: {} });
      expect(resUpstream.statusCode).toBe(503);
      expect(resUpstream.json()).toEqual({ error: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' });
      expect(auditSpy).toHaveBeenCalledWith(expect.objectContaining({
        configKey: 'hertzbeat.sso_session',
        result: 'failure',
        errorMessage: 'HERTZBEAT_UPSTREAM_UNAVAILABLE',
      }));

      // 200 success binds uiOrigin; audit log must never contain token/refreshToken
      runtimeValue = {
        mode: 'db',
        sourceId: 's1',
        uiOrigin: 'http://localhost:1157',
        client: {
          origin: 'http://127.0.0.1:1157',
          authMode: 'password',
          hasSsoBridge: async () => true,
          createSsoSession: async () => ({
            kind: 'found',
            data: { token: 'hb-secret-jwt', refreshToken: 'hb-secret-ref', user: { name: 'admin', avatar: './assets/img/avatar.svg', email: 'administrator', role: '["admin"]' } },
          }),
        },
      };
      auditSpy.mockClear();
      const resOk = await app.inject({ method: 'POST', url: path, payload: {} });
      expect(resOk.statusCode).toBe(200);
      expect(resOk.headers['cache-control']).toBe('private, no-store');
      expect(resOk.json()).toMatchObject({
        token: 'hb-secret-jwt',
        refreshToken: 'hb-secret-ref',
        uiOrigin: 'http://localhost:1157',
        user: { name: 'admin', role: '["admin"]' },
      });
      expect(auditSpy).toHaveBeenCalledOnce();
      expect(JSON.stringify(auditSpy.mock.calls[0])).not.toContain('hb-secret-jwt');
      expect(JSON.stringify(auditSpy.mock.calls[0])).not.toContain('hb-secret-ref');

      // Falls back uiOrigin to client.origin when rt.uiOrigin is absent; audit rejection is logged not fatal
      runtimeValue = { ...runtimeValue, uiOrigin: undefined };
      auditSpy.mockRejectedValueOnce(new Error('audit down'));
      const logErrSpy = vi.spyOn(app.log, 'error').mockImplementation(() => undefined);
      const resFallbackOrigin = await app.inject({ method: 'POST', url: path, payload: {} });
      expect(resFallbackOrigin.statusCode).toBe(200);
      expect(resFallbackOrigin.json().uiOrigin).toBe('http://127.0.0.1:1157');
      expect(logErrSpy).toHaveBeenCalledWith(
        { reasonCode: 'HERTZBEAT_SSO_AUDIT_FAILED' },
        'Failed to persist HertzBeat SSO session audit',
      );
      logErrSpy.mockRestore();

      // 403 for service actor, resourceBoundary actor, and unprivileged actor
      currentActor = { ...currentActor, principalKind: 'service' };
      expect((await app.inject({ method: 'POST', url: path, payload: {} })).statusCode).toBe(403);
      currentActor = {
        userId: 7, username: 'ops', roles: ['operator'], permissions: ['instance:view'], instanceScopes: {}, sessionVersion: 1, requestId: 'r',
        resourceBoundary: { instanceIds: [1], serverIds: [], networkDeviceIds: [] },
      };
      expect((await app.inject({ method: 'POST', url: path, payload: {} })).statusCode).toBe(403);
      currentActor = { userId: 8, username: 'viewer0', roles: [], permissions: [], instanceScopes: {}, sessionVersion: 1, requestId: 'r' };
      expect((await app.inject({ method: 'POST', url: path, payload: {} })).statusCode).toBe(403);
    } finally {
      auditSpy.mockRestore();
      await app.close();
    }
  });

  it('closes runtime dispatchers on Fastify app shutdown (#1237)', async () => {
    const closeSpy = vi.fn(async () => undefined);
    const app = Fastify();
    registerHertzBeatConfigRoutes(
      app,
      async () => {},
      undefined,
      undefined,
      { resolve: async () => null, close: closeSpy },
    );
    await app.close();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});
