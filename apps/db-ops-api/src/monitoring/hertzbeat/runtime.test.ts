import { describe, expect, it, vi } from 'vitest';
import { startHertzBeatStub } from '../../../tests/helpers/index.js';
import type { HertzBeatConfigService, StoredHertzBeatConfig } from './config-service.js';
import type { HertzBeatPinnedFetchHandle } from './pinned-fetch.js';
import { HertzBeatRuntimeManager } from './runtime.js';

const mkStored = (o: Partial<StoredHertzBeatConfig> = {}): StoredHertzBeatConfig => ({
  enabled: true, sourceId: 'default', apiOrigin: 'http://127.0.0.1:1157', uiOrigin: null,
  authMode: 'token', username: '', passwordEncrypted: null, tokenEncrypted: 'cipher', allowedMonitorHosts: [], ...o,
});
const okJson = (data: unknown) => new Response(JSON.stringify({ code: 0, data }), { status: 200, headers: { 'content-type': 'application/json' } });
const mkDbPool = () => ({
  execute: vi.fn(async (sql: string) => (sql.includes('FROM database_instances')
    ? [[{ id: 5, host: '192.0.2.5', port: 3306, database_name: 'app', hertzbeat_monitor_id: 55, hertzbeat_app: 'mysql', hertzbeat_monitor_host: null, hertzbeat_monitor_port: null, hertzbeat_bound_at_ms: 1_700_000_000_000 }]]
    : [[]])),
});

function makeConfigService(initial: { stored: StoredHertzBeatConfig | null; password?: string; token?: string }) {
  let state = initial;
  const listeners = new Set<() => void>();
  const service: Pick<HertzBeatConfigService, 'resolveStoredWithSecrets' | 'onChange' | 'isCachedDbEnabled'> = {
    resolveStoredWithSecrets: vi.fn(async () => state),
    onChange: (fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    isCachedDbEnabled: () => Boolean(state.stored?.enabled),
  };
  return {
    service: service as unknown as HertzBeatConfigService,
    setState(next: typeof initial) { state = next; for (const fn of listeners) fn(); },
  };
}

describe('HertzBeatRuntimeManager', () => {
  const legacyEnv: NodeJS.ProcessEnv = {
    SLIDE_HERTZBEAT_READ_ORIGIN: 'https://127.0.0.1:29443', SLIDE_HERTZBEAT_READ_TOKEN: 'legacy-fixture-val',
    SLIDE_HERTZBEAT_SOURCE_ID: 'legacy-src', SLIDE_HERTZBEAT_VIEWER_ORIGIN: 'https://hb.example.internal',
  };

  it('uses DB row as single source and never merges or falls back to .env when disabled', async () => {
    const cfg = makeConfigService({ stored: mkStored({ enabled: false }), token: 'db-fixture-val' });
    const mgr = new HertzBeatRuntimeManager(cfg.service, () => null, () => legacyEnv);
    expect(await mgr.resolve()).toBeNull();
    expect(await mgr.inspectConfigState()).toBe('disabled');
  });

  it('returns null when no DB row exists even if legacy .env variables are present', async () => {
    const mgr = new HertzBeatRuntimeManager(makeConfigService({ stored: null }).service, () => null, () => legacyEnv);
    expect(await mgr.resolve()).toBeNull();
    expect(await mgr.inspectConfigState()).toBe('absent');
  });

  it('hot-reloads from unconfigured/disabled to enabled DB mode and notifies listeners', async () => {
    const cfg = makeConfigService({ stored: null });
    const mgr = new HertzBeatRuntimeManager(cfg.service, () => null, () => ({}));
    const onChange = vi.fn();
    mgr.onChange(onChange);
    expect(await mgr.resolve()).toBeNull();

    cfg.setState({ stored: mkStored({ sourceId: 'prod-hb', uiOrigin: 'https://monitor.internal', allowedMonitorHosts: ['host.docker.internal'] }), token: 'db-fixture-val' });
    expect(onChange).toHaveBeenCalledTimes(1);
    const rt = await mgr.resolve();
    expect(rt).toMatchObject({ mode: 'db', sourceId: 'prod-hb', uiOrigin: 'https://monitor.internal', allowedMonitorHosts: ['host.docker.internal'] });
  });

  it('shares define and monitorDetail caches across resolve() calls and clears them on config change', async () => {
    let [defineCalls, detailCalls] = [0, 0];
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/api/monitor/55') { detailCalls += 1; return okJson({ monitor: { id: 55, app: 'mysql', name: 'db', instance: '192.0.2.5:3306', status: 1, intervals: 60 }, params: [] }); }
      if (pathname === '/api/apps/mysql/define') { defineCalls += 1; return okJson({ app: 'mysql', metrics: [{ name: 'basic', priority: 0, fields: [{ field: 'version', type: 1, label: false }] }] }); }
      return new Response('nope', { status: 404 });
    });
    const stored = mkStored({ tokenEncrypted: 'cipher-a' });
    const cfg = makeConfigService({ stored, token: 'tok-a' });
    const mgr = new HertzBeatRuntimeManager(cfg.service, () => mkDbPool() as any, () => ({}), mockFetch);

    await (await mgr.resolve())!.reader.read('displayCatalog', { monitorId: 55 });
    await (await mgr.resolve())!.reader.read('displayCatalog', { monitorId: 55 });
    expect([defineCalls, detailCalls]).toEqual([1, 1]);

    cfg.setState({ stored: { ...stored, tokenEncrypted: 'cipher-b' }, token: 'tok-b' });
    await (await mgr.resolve())!.reader.read('displayCatalog', { monitorId: 55 });
    expect([defineCalls, detailCalls]).toEqual([2, 2]);
  });

  it('prevents a pre-invalidation runtime from poisoning the post-change runtime cache and clears cache when disabled', async () => {
    let releaseDetailA!: () => void;
    let holdDetailA = true;
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      const isA = url.origin === 'http://127.0.0.1:1157';
      const tag = isA ? 'origin-a' : 'origin-b';
      if (url.pathname === '/api/monitor/55') {
        if (isA && holdDetailA) { holdDetailA = false; await new Promise<void>((r) => { releaseDetailA = r; }); }
        return okJson({ monitor: { id: 55, app: 'mysql', name: `db-${tag}`, instance: '192.0.2.5:3306', status: isA ? 2 : 1, intervals: isA ? 30 : 120 }, params: [{ field: 'community', paramValue: `secret-${tag}` }] });
      }
      if (url.pathname === '/api/apps/mysql/define') return okJson({ app: 'mysql', metrics: [{ name: 'basic', priority: 0, i18n: { 'zh-CN': `基础-${tag}` }, fields: [{ field: 'version', type: 1, label: false }] }] });
      return new Response('nope', { status: 404 });
    });
    const storedA = mkStored({ tokenEncrypted: 'cipher-a' });
    const storedB = mkStored({ apiOrigin: 'http://127.0.0.1:1158', tokenEncrypted: 'cipher-b' });
    let current = { stored: storedA as StoredHertzBeatConfig | null, token: 'tok-a' };
    const cfg = makeConfigService(current);
    const mgr = new HertzBeatRuntimeManager(cfg.service, () => mkDbPool() as any, () => ({}), mockFetch);

    const rt1 = (await mgr.resolve())!;
    const rt1InFlight = rt1.reader.read('displayCatalog', { monitorId: 55 });
    await vi.waitFor(() => expect(releaseDetailA).toBeTypeOf('function'));

    cfg.setState({ stored: storedB, token: 'tok-b' });
    const rt2 = (await mgr.resolve())!;
    expect(rt1.readCache).not.toBe(rt2.readCache);
    expect(rt1.client).not.toBe(rt2.client);

    releaseDetailA();
    await rt1InFlight;
    await rt1.createReader().read('displayCatalog', { monitorId: 55 });

    const rt2Catalog = await rt2.reader.read('displayCatalog', { monitorId: 55 }) as { monitor: { status: number; intervals: number }; summary: { name: string | null }; data: Array<{ label: string }> };
    expect(rt2Catalog.monitor).toMatchObject({ status: 1, intervals: 120 });
    expect(rt2Catalog.summary.name).toBe('db-origin-b');
    expect(rt2Catalog.data.map((g) => g.label)).toEqual(['基础-origin-b']);
    expect(JSON.stringify(rt2Catalog)).not.toContain('origin-a');

    const clearSpy = vi.spyOn(rt2.readCache!, 'clear');
    current = { stored: { ...storedB, enabled: false }, token: 'tok-b' };
    (cfg.service.resolveStoredWithSecrets as ReturnType<typeof vi.fn>).mockImplementation(async () => current);
    expect(await mgr.resolve()).toBeNull();
    expect(clearSpy).toHaveBeenCalledTimes(1);

    current = { stored: storedB, token: 'tok-b' };
    const rt3 = (await mgr.resolve())!;
    expect(rt3.readCache).not.toBe(rt2.readCache);
    expect(rt3.client).not.toBe(rt2.client);
  });

  it('wires default pinned undici fetch, blocks DNS rebinding, and closes old dispatchers on hot-reload/disable/close (#1237)', async () => {
    const stub = await startHertzBeatStub({
      'GET /api/summary': { headers: { connection: 'close' }, body: { code: 0, data: { apps: [{ app: 'mysql', size: 2 }] } } },
    });
    let dnsTarget = '127.0.0.1';
    const baseStored = mkStored({ apiOrigin: `http://hb.internal:${stub.port}`, tokenEncrypted: 'cipher-1' });
    const cfg = makeConfigService({ stored: baseStored, token: 'tok-1' });
    const mgr = new HertzBeatRuntimeManager(cfg.service, () => null, () => ({ PORT: '3000', AGENT_WS_PORT: '28888' }), undefined, { lookup: async () => [{ address: dnsTarget }] });
    const getCachedPinned = () => (mgr as unknown as { cachedClient: { pinnedFetch?: HertzBeatPinnedFetchHandle } | null }).cachedClient?.pinnedFetch;

    try {
      const rt1 = (await mgr.resolve())!;
      const pinned1 = getCachedPinned();
      expect(pinned1).toBeDefined();
      expect(pinned1!.dispatcher.closed).toBe(false);
      expect(await rt1.client!.summary()).toEqual({ kind: 'found', data: { apps: [{ app: 'mysql', size: 2 }] } });
      expect(stub.requests).toHaveLength(1);

      dnsTarget = '169.254.169.254';
      expect(await rt1.client!.summary()).toEqual({ kind: 'upstream_unavailable', reason: 'HERTZBEAT_ORIGIN_DENIED' });
      expect(stub.requests).toHaveLength(1);

      dnsTarget = '127.0.0.1';
      cfg.setState({ stored: { ...baseStored, tokenEncrypted: 'cipher-2' }, token: 'tok-2' });
      expect(pinned1!.dispatcher.closed).toBe(true);

      const rt2 = (await mgr.resolve())!;
      const pinned2 = getCachedPinned();
      expect(pinned2).toBeDefined();
      expect(pinned2).not.toBe(pinned1);
      expect(await rt2.client!.summary()).toEqual({ kind: 'found', data: { apps: [{ app: 'mysql', size: 2 }] } });
      expect(stub.requests).toHaveLength(2);

      await mgr.close();
      expect(pinned1!.dispatcher.destroyed).toBe(true);
      expect(pinned2!.dispatcher.closed).toBe(true);
      expect(pinned2!.dispatcher.destroyed).toBe(true);
      expect(getCachedPinned()).toBeUndefined();
    } finally {
      await mgr.close();
      await stub.close();
    }
  });
});
