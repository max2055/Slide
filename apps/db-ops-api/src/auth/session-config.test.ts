import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from './actor-context.js';
import { registerAuthSessionConfigRoutes } from './session-config-routes.js';
import { PlatformUnavailableError } from '../lifecycle/platform-unavailable.js';
import {
  AuthSessionConfigService, DEFAULT_SESSION_IDLE_TIMEOUT_MINUTES, MAX_SESSION_IDLE_TIMEOUT_MINUTES,
  MIN_SESSION_IDLE_TIMEOUT_MINUTES, SESSION_IDLE_TIMEOUT_CONFIG_KEY, authSessionConfigService,
} from './session-config.js';

const actor = (permissions: string[]): ActorContext => ({ userId: 7, username: 'alice', roles: [], permissions, sessionVersion: 1, instanceScopes: {}, requestId: 'session-config-test' });
const svcFor = (execute: ReturnType<typeof vi.fn>) => new AuthSessionConfigService(() => ({ execute }));

describe('AuthSessionConfigService & routes', () => {
  afterEach(() => vi.restoreAllMocks());

  it('defaults when absent, fails closed on read/invalid/shape errors, calculates expiry/token windows, and validates writes', async () => {
    await expect(svcFor(vi.fn().mockResolvedValue([[]])).get()).resolves.toMatchObject({ idleTimeoutMinutes: DEFAULT_SESSION_IDLE_TIMEOUT_MINUTES });

    const selExec = vi.fn().mockResolvedValueOnce([[{ config_value: '5' }]]).mockRejectedValueOnce(new Error('private SQL and credential sentinel'));
    const selSvc = svcFor(selExec);
    await expect(selSvc.get()).resolves.toMatchObject({ idleTimeoutMinutes: 5 });
    await expect(selSvc.get()).rejects.toThrow();
    await expect(new AuthSessionConfigService(() => null).get()).rejects.toThrow();
    await expect(svcFor(vi.fn().mockResolvedValue([{}])).get()).rejects.toThrow();

    for (const v of ['4.5', '4', '43201', '', 'NaN', 'Infinity', '0x5', null, true, {}, []]) {
      await expect(svcFor(vi.fn().mockResolvedValue([[{ config_value: v }]])).get()).rejects.toThrow();
    }

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(svcFor(vi.fn().mockRejectedValue(new Error('private SQL credential sentinel'))).get()).rejects.toMatchObject({ statusCode: 503 });
    await expect(svcFor(vi.fn().mockResolvedValue([[{ config_value: 'private stored sentinel' }]])).get()).rejects.toMatchObject({ statusCode: 503 });
    expect(warn.mock.calls).toEqual([['SESSION_CONFIG_READ_FAILED'], ['SESSION_CONFIG_INVALID']]);

    const readSvc = svcFor(vi.fn().mockResolvedValue([[{ config_value: '60' }]]));
    const cfg = await readSvc.get();
    expect(cfg).toEqual({ idleTimeoutMinutes: 60, minIdleTimeoutMinutes: MIN_SESSION_IDLE_TIMEOUT_MINUTES, maxIdleTimeoutMinutes: MAX_SESSION_IDLE_TIMEOUT_MINUTES });
    expect(readSvc.expiresAt(cfg, Date.parse('2030-01-01T00:00:00Z')).toISOString()).toBe('2030-01-01T01:00:00.000Z');

    for (const [idle, secs] of [[5, 240], [60, 3540], [61, 3600], [10080, 3600]] as const) {
      const s = svcFor(vi.fn().mockResolvedValue([[{ config_value: String(idle) }]]));
      expect(s.accessTokenSeconds(await s.get())).toBe(secs);
    }

    const setExec = vi.fn().mockResolvedValue([{ affectedRows: 1 }]);
    await expect(svcFor(setExec).set(120, 7)).resolves.toMatchObject({ idleTimeoutMinutes: 120 });
    expect(setExec).toHaveBeenCalledWith(expect.stringContaining('ON DUPLICATE KEY UPDATE'), [SESSION_IDLE_TIMEOUT_CONFIG_KEY, '120', 'number', expect.stringContaining('无操作'), 7]);
    for (const bad of [4, 43_201, 5.5, Number.NaN]) await expect(svcFor(vi.fn()).set(bad, 7)).rejects.toThrow('SESSION_CONFIG_UPDATE_INVALID');
  });

  it('restricts routes to admins, surfaces 503 without defaults, and enforces strict body on PUT', async () => {
    const appFor = async (permissions: string[]) => {
      const app = Fastify();
      await registerAuthSessionConfigRoutes(app, async req => { req.user = actor(permissions); });
      return app;
    };

    const viewer = await appFor(['config:view']);
    try {
      expect((await viewer.inject({ method: 'GET', url: '/api/auth/session-config' })).statusCode).toBe(403);
      expect((await viewer.inject({ method: 'PUT', url: '/api/auth/session-config', payload: { idleTimeoutMinutes: 60 } })).statusCode).toBe(403);
    } finally { await viewer.close(); }

    const admin = await appFor(['admin:*']);
    try {
      const getSpy = vi.spyOn(authSessionConfigService, 'get').mockRejectedValueOnce(new PlatformUnavailableError());
      const unavail = await admin.inject({ method: 'GET', url: '/api/auth/session-config' });
      expect([unavail.statusCode, 'idleTimeoutMinutes' in unavail.json()]).toEqual([503, false]);

      getSpy.mockResolvedValue({ idleTimeoutMinutes: 60, minIdleTimeoutMinutes: 5, maxIdleTimeoutMinutes: 43_200 });
      const setSpy = vi.spyOn(authSessionConfigService, 'set').mockResolvedValue({ idleTimeoutMinutes: 120, minIdleTimeoutMinutes: 5, maxIdleTimeoutMinutes: 43_200 });
      expect((await admin.inject({ method: 'GET', url: '/api/auth/session-config' })).json()).toMatchObject({ idleTimeoutMinutes: 60 });
      expect((await admin.inject({ method: 'PUT', url: '/api/auth/session-config', payload: { idleTimeoutMinutes: 120 } })).json()).toMatchObject({ idleTimeoutMinutes: 120 });
      expect(setSpy).toHaveBeenCalledWith(120, 7);
      expect((await admin.inject({ method: 'PUT', url: '/api/auth/session-config', payload: { idleTimeoutMinutes: 120, unexpected: true } })).statusCode).toBe(400);
      expect(setSpy).toHaveBeenCalledTimes(1);
    } finally { await admin.close(); }
  });
});
