import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import type { HertzBeatConfigService, StoredHertzBeatConfig } from './config-service.js';
import type { HertzBeatPinnedFetchHandle } from './pinned-fetch.js';
import { HertzBeatRuntimeManager } from './runtime.js';

function makeConfigService(initial: { stored: StoredHertzBeatConfig | null; password?: string; token?: string }) {
  let state = initial;
  const listeners = new Set<() => void>();
  const service: Pick<HertzBeatConfigService, 'resolveStoredWithSecrets' | 'onChange' | 'isCachedDbEnabled'> = {
    resolveStoredWithSecrets: vi.fn(async () => state),
    onChange: (fn) => {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    isCachedDbEnabled: () => Boolean(state.stored?.enabled),
  };
  return {
    service: service as unknown as HertzBeatConfigService,
    setState(next: typeof initial) {
      state = next;
      for (const fn of listeners) fn();
    },
  };
}

describe('HertzBeatRuntimeManager', () => {
  const legacyEnv: NodeJS.ProcessEnv = {
    SLIDE_HERTZBEAT_READ_ORIGIN: 'https://127.0.0.1:29443',
    SLIDE_HERTZBEAT_READ_TOKEN: 'legacy-fixture-val',
    SLIDE_HERTZBEAT_SOURCE_ID: 'legacy-src',
    SLIDE_HERTZBEAT_VIEWER_ORIGIN: 'https://hb.example.internal',
  };

  it('uses DB row as single source and never merges or falls back to .env when disabled', async () => {
    const cfg = makeConfigService({
      stored: {
        enabled: false,
        sourceId: 'default',
        apiOrigin: 'http://127.0.0.1:1157',
        uiOrigin: null,
        authMode: 'token',
        username: '',
        passwordEncrypted: null,
        tokenEncrypted: 'cipher',
        allowedMonitorHosts: [],
      },
      token: 'db-fixture-val',
    });
    const mgr = new HertzBeatRuntimeManager(cfg.service, () => null, () => legacyEnv);
    expect(await mgr.resolve()).toBeNull();
    expect(await mgr.inspectConfigState()).toBe('disabled');
  });

  it('returns null when no DB row exists even if legacy .env variables are present', async () => {
    const cfg = makeConfigService({ stored: null });
    const mgr = new HertzBeatRuntimeManager(cfg.service, () => null, () => legacyEnv);
    expect(await mgr.resolve()).toBeNull();
    expect(await mgr.inspectConfigState()).toBe('absent');
  });

  it('hot-reloads from unconfigured/disabled to enabled DB mode and notifies listeners', async () => {
    const cfg = makeConfigService({ stored: null });
    const mgr = new HertzBeatRuntimeManager(cfg.service, () => null, () => ({}));
    const onChange = vi.fn();
    mgr.onChange(onChange);

    expect(await mgr.resolve()).toBeNull();

    cfg.setState({
      stored: {
        enabled: true,
        sourceId: 'prod-hb',
        apiOrigin: 'http://127.0.0.1:1157',
        uiOrigin: 'https://monitor.internal',
        authMode: 'token',
        username: '',
        passwordEncrypted: null,
        tokenEncrypted: 'cipher',
        allowedMonitorHosts: ['host.docker.internal'],
      },
      token: 'db-fixture-val',
    });

    expect(onChange).toHaveBeenCalledTimes(1);
    const rt = await mgr.resolve();
    expect(rt?.mode).toBe('db');
    expect(rt?.sourceId).toBe('prod-hb');
    expect(rt?.uiOrigin).toBe('https://monitor.internal');
    expect(rt?.allowedMonitorHosts).toEqual(['host.docker.internal']);
  });

  it('shares define and monitorDetail caches across resolve() calls and clears them on config change', async () => {
    let defineCalls = 0;
    let detailCalls = 0;
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/monitor/55') {
        detailCalls += 1;
        return new Response(JSON.stringify({
          code: 0,
          data: { monitor: { id: 55, app: 'mysql', name: 'db', instance: '192.0.2.5:3306', status: 1, intervals: 60 }, params: [] },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.pathname === '/api/apps/mysql/define') {
        defineCalls += 1;
        return new Response(JSON.stringify({
          code: 0,
          data: { app: 'mysql', metrics: [{ name: 'basic', priority: 0, fields: [{ field: 'version', type: 1, label: false }] }] },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('nope', { status: 404 });
    });
    const pool = {
      execute: vi.fn(async (sql: string) => {
        if (sql.includes('FROM database_instances')) {
          return [[{
            id: 5, host: '192.0.2.5', port: 3306, database_name: 'app',
            hertzbeat_monitor_id: 55, hertzbeat_app: 'mysql',
            hertzbeat_monitor_host: null, hertzbeat_monitor_port: null, hertzbeat_bound_at_ms: 1_700_000_000_000,
          }]];
        }
        return [[]];
      }),
    };
    const stored: StoredHertzBeatConfig = {
      enabled: true,
      sourceId: 'default',
      apiOrigin: 'http://127.0.0.1:1157',
      uiOrigin: null,
      authMode: 'token',
      username: '',
      passwordEncrypted: null,
      tokenEncrypted: 'cipher-a',
      allowedMonitorHosts: [],
    };
    const cfg = makeConfigService({ stored, token: 'tok-a' });
    const mgr = new HertzBeatRuntimeManager(cfg.service, () => pool as any, () => ({}), mockFetch);

    const rt1 = (await mgr.resolve())!;
    await rt1.reader.read('displayCatalog', { monitorId: 55 });
    const rt2 = (await mgr.resolve())!;
    await rt2.reader.read('displayCatalog', { monitorId: 55 });
    expect(defineCalls).toBe(1);
    expect(detailCalls).toBe(1);

    // Triggering a config update clears both caches immediately.
    cfg.setState({ stored: { ...stored, tokenEncrypted: 'cipher-b' }, token: 'tok-b' });
    const rt3 = (await mgr.resolve())!;
    await rt3.reader.read('displayCatalog', { monitorId: 55 });
    expect(defineCalls).toBe(2);
    expect(detailCalls).toBe(2);
  });

  it('prevents a pre-invalidation runtime from poisoning the post-change runtime cache and clears cache when disabled', async () => {
    let releaseDetailA!: () => void;
    let holdDetailA = true;
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      const isOriginA = url.origin === 'http://127.0.0.1:1157';
      const tag = isOriginA ? 'origin-a' : 'origin-b';
      if (url.pathname === '/api/monitor/55') {
        if (isOriginA && holdDetailA) {
          holdDetailA = false;
          await new Promise<void>((r) => { releaseDetailA = r; });
        }
        return new Response(JSON.stringify({
          code: 0,
          data: {
            monitor: { id: 55, app: 'mysql', name: `db-${tag}`, instance: '192.0.2.5:3306', status: isOriginA ? 2 : 1, intervals: isOriginA ? 30 : 120 },
            params: [{ field: 'community', paramValue: `secret-${tag}` }],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.pathname === '/api/apps/mysql/define') {
        return new Response(JSON.stringify({
          code: 0,
          data: {
            app: 'mysql',
            metrics: [{ name: 'basic', priority: 0, i18n: { 'zh-CN': `基础-${tag}` }, fields: [{ field: 'version', type: 1, label: false }] }],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('nope', { status: 404 });
    });
    const pool = {
      execute: vi.fn(async (sql: string) => {
        if (sql.includes('FROM database_instances')) {
          return [[{
            id: 5, host: '192.0.2.5', port: 3306, database_name: 'app',
            hertzbeat_monitor_id: 55, hertzbeat_app: 'mysql',
            hertzbeat_monitor_host: null, hertzbeat_monitor_port: null, hertzbeat_bound_at_ms: 1_700_000_000_000,
          }]];
        }
        return [[]];
      }),
    };
    const storedA: StoredHertzBeatConfig = {
      enabled: true,
      sourceId: 'default',
      apiOrigin: 'http://127.0.0.1:1157',
      uiOrigin: null,
      authMode: 'token',
      username: '',
      passwordEncrypted: null,
      tokenEncrypted: 'cipher-a',
      allowedMonitorHosts: [],
    };
    const storedB: StoredHertzBeatConfig = {
      ...storedA,
      apiOrigin: 'http://127.0.0.1:1158',
      tokenEncrypted: 'cipher-b',
    };
    let current = { stored: storedA as StoredHertzBeatConfig | null, token: 'tok-a' };
    const cfg = makeConfigService(current);
    const mgr = new HertzBeatRuntimeManager(cfg.service, () => pool as any, () => ({}), mockFetch);

    // 1. Start a read on rt1 (origin A), pause inside fetchMonitorDetail, switch config to origin B, then resume rt1.
    const rt1 = (await mgr.resolve())!;
    const rt1InFlight = rt1.reader.read('displayCatalog', { monitorId: 55 });
    await vi.waitFor(() => expect(releaseDetailA).toBeTypeOf('function'));

    cfg.setState({ stored: storedB, token: 'tok-b' });
    const rt2 = (await mgr.resolve())!;
    expect(rt1.readCache).not.toBe(rt2.readCache);
    expect(rt1.client).not.toBe(rt2.client);

    releaseDetailA();
    await rt1InFlight;

    // 2. Also start a brand-new read on rt1 *after* invalidation; it must not poison rt2's cache.
    await rt1.createReader().read('displayCatalog', { monitorId: 55 });

    // rt2 must observe origin B's monitor detail and define, never origin A's.
    const rt2Catalog = await rt2.reader.read('displayCatalog', { monitorId: 55 }) as {
      monitor: { status: number; intervals: number };
      summary: { name: string | null };
      data: Array<{ label: string }>;
    };
    expect(rt2Catalog.monitor).toMatchObject({ status: 1, intervals: 120 });
    expect(rt2Catalog.summary.name).toBe('db-origin-b');
    expect(rt2Catalog.data.map((g) => g.label)).toEqual(['基础-origin-b']);
    expect(JSON.stringify(rt2Catalog)).not.toContain('origin-a');

    // 3. Disabling config without firing onChange clears the cached client/cache on resolve() -> null.
    const clearSpy = vi.spyOn(rt2.readCache!, 'clear');
    current = { stored: { ...storedB, enabled: false }, token: 'tok-b' };
    (cfg.service.resolveStoredWithSecrets as ReturnType<typeof vi.fn>).mockImplementation(async () => current);
    expect(await mgr.resolve()).toBeNull();
    expect(clearSpy).toHaveBeenCalledTimes(1);

    // Re-enabling gets a fresh client and readCache.
    current = { stored: storedB, token: 'tok-b' };
    const rt3 = (await mgr.resolve())!;
    expect(rt3.readCache).not.toBe(rt2.readCache);
    expect(rt3.client).not.toBe(rt2.client);
  });

  it('wires default pinned undici fetch, blocks DNS rebinding, and closes old dispatchers on hot-reload/disable/close (#1237)', async () => {
    let hits = 0;
    const server = http.createServer((req, res) => {
      hits += 1;
      if (req.url === '/api/summary') {
        res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({ code: 0, data: { apps: [{ app: 'mysql', size: 2 }] } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    let dnsTarget = '127.0.0.1';
    const baseStored: StoredHertzBeatConfig = {
      enabled: true,
      sourceId: 'default',
      apiOrigin: `http://hb.internal:${port}`,
      uiOrigin: null,
      authMode: 'token',
      username: '',
      passwordEncrypted: null,
      tokenEncrypted: 'cipher-1',
      allowedMonitorHosts: [],
    };
    const cfg = makeConfigService({ stored: baseStored, token: 'tok-1' });
    const mgr = new HertzBeatRuntimeManager(
      cfg.service,
      () => null,
      () => ({ PORT: '3000', AGENT_WS_PORT: '28888' }),
      undefined,
      { lookup: async () => [{ address: dnsTarget }] },
    );

    const getCachedPinned = () => (mgr as unknown as {
      cachedClient: { pinnedFetch?: HertzBeatPinnedFetchHandle } | null;
    }).cachedClient?.pinnedFetch;

    try {
      const rt1 = (await mgr.resolve())!;
      const pinned1 = getCachedPinned();
      expect(pinned1).toBeDefined();
      expect(pinned1!.dispatcher.closed).toBe(false);

      expect(await rt1.client!.summary()).toEqual({ kind: 'found', data: { apps: [{ app: 'mysql', size: 2 }] } });
      expect(hits).toBe(1);

      // Rebind DNS to cloud metadata IP -> blocked fail-closed without reaching server.
      dnsTarget = '169.254.169.254';
      expect(await rt1.client!.summary()).toEqual({ kind: 'upstream_unavailable', reason: 'HERTZBEAT_ORIGIN_DENIED' });
      expect(hits).toBe(1);

      // Restore valid DNS and hot-reload credentials -> old dispatcher must be closed, new one active.
      dnsTarget = '127.0.0.1';
      cfg.setState({ stored: { ...baseStored, tokenEncrypted: 'cipher-2' }, token: 'tok-2' });
      expect(pinned1!.dispatcher.closed).toBe(true);

      const rt2 = (await mgr.resolve())!;
      const pinned2 = getCachedPinned();
      expect(pinned2).toBeDefined();
      expect(pinned2).not.toBe(pinned1);
      expect(await rt2.client!.summary()).toEqual({ kind: 'found', data: { apps: [{ app: 'mysql', size: 2 }] } });
      expect(hits).toBe(2);

      // Explicit runtime.close() drains and destroys the active and previously invalidated dispatchers.
      await mgr.close();
      expect(pinned1!.dispatcher.destroyed).toBe(true);
      expect(pinned2!.dispatcher.closed).toBe(true);
      expect(pinned2!.dispatcher.destroyed).toBe(true);
      expect(getCachedPinned()).toBeUndefined();
    } finally {
      await mgr.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
