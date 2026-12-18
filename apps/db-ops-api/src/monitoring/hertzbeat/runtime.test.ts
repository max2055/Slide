import { describe, expect, it, vi } from 'vitest';
import type { HertzBeatConfigService, StoredHertzBeatConfig } from './config-service.js';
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
});
