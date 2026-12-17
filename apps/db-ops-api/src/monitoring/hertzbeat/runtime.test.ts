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
    expect(await mgr.isDbSingleSourceActive()).toBe(true);
  });

  it('falls back to legacy .env only when no DB row exists', async () => {
    const cfg = makeConfigService({ stored: null });
    const mgr = new HertzBeatRuntimeManager(cfg.service, () => null, () => legacyEnv);
    const rt = await mgr.resolve();
    expect(rt?.mode).toBe('legacy');
    expect(rt?.sourceId).toBe('legacy-src');
    expect(rt?.viewerOrigin).toBe('https://hb.example.internal');
    expect(await mgr.inspectConfigState()).toBe('absent');
    expect(await mgr.isDbSingleSourceActive()).toBe(false);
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
});
