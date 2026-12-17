import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { auditLogManager } from '../../audit/audit-log.js';
import type { ActorContext } from '../../auth/actor-context.js';
import { registerHttpSecurity } from '../../security/http-security.js';
import {
  ALERT_RULE_BINDINGS_CONFIG_KEY,
  AlertRuleBindingsError,
  AlertRuleBindingsService,
} from './alert-rule-bindings-service.js';
import { registerHertzBeatConfigRoutes } from './config-routes.js';
import type { HertzBeatConfigExecutor } from './config-service.js';

function createMemoryPool(options: {
  initial?: string | null;
  liveMonitors?: Array<{ monitor_id: number; app: string; monitor_host?: string | null; host: string; monitor_port?: number | null; port: number }>;
  failConfig?: boolean;
} = {}) {
  let stored: string | null = options.initial ?? null;
  let writes = 0;
  let deletes = 0;
  let configReads = 0;
  const liveMonitors = options.liveMonitors ?? [];
  const execute: HertzBeatConfigExecutor['execute'] = vi.fn(async (sql: string, values: unknown[] = []): Promise<[any, unknown?]> => {
    if (sql.includes('SELECT config_value FROM system_config')) {
      const key = values[0];
      if (key === ALERT_RULE_BINDINGS_CONFIG_KEY) {
        configReads += 1;
        if (options.failConfig) throw new Error('db down');
        return [stored === null ? [] : [{ config_value: stored }], []];
      }
      return [[], []];
    }
    if (sql.includes('INSERT INTO system_config')) {
      if (options.failConfig) throw new Error('db down');
      writes += 1;
      stored = String(values[1]);
      return [{ affectedRows: 1 }, []];
    }
    if (sql.includes('DELETE FROM system_config')) {
      if (options.failConfig) throw new Error('db down');
      deletes += 1;
      stored = null;
      return [{ affectedRows: 1 }, []];
    }
    if (sql.includes('FROM database_instances')) {
      const ids = new Set(values.map(Number));
      return [liveMonitors.filter((m) => ids.has(m.monitor_id)).map((m) => ({
        monitor_id: m.monitor_id,
        app: m.app,
        monitor_host: m.monitor_host ?? null,
        host: m.host,
        monitor_port: m.monitor_port ?? null,
        port: m.port,
      })), []];
    }
    if (sql.includes('FROM servers') || sql.includes('FROM network_devices')) {
      return [[], []];
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  });
  return {
    pool: { execute } as HertzBeatConfigExecutor,
    execute,
    getStored: () => stored,
    setStored: (val: string | null) => { stored = val; },
    getWrites: () => writes,
    getDeletes: () => deletes,
    getConfigReads: () => configReads,
  };
}

describe('AlertRuleBindingsService', () => {
  const sampleA = { ruleId: 10, monitorId: 101, metricId: 'mysql.availability', verifiedFromMs: 1_700_000_000_000 };
  const sampleB = { ruleId: 2, monitorId: 102, metricId: 'linux.availability', verifiedFromMs: 1_700_000_000_000 };

  it('resolves priority db > env > none, allows explicit empty DB override, and restores env on reset', async () => {
    const mem = createMemoryPool({
      liveMonitors: [
        { monitor_id: 101, app: 'mysql', host: '10.0.0.1', port: 3306 },
        { monitor_id: 102, app: 'linux', host: '10.0.0.2', port: 22 },
      ],
    });
    const env: NodeJS.ProcessEnv = {
      SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS: JSON.stringify([sampleA]),
    };
    const svc = new AlertRuleBindingsService(() => mem.pool, () => env);

    expect(await svc.getPublic()).toEqual({ items: [sampleA], source: 'env', hasDbOverride: false });

    // Empty DB array explicitly overrides env fallback.
    const cleared = await svc.save({ items: [] }, 7);
    expect(cleared).toEqual({
      bindings: { items: [], source: 'db', hasDbOverride: true },
      changed: true,
      count: 0,
    });
    expect(await svc.getPublic()).toEqual({ items: [], source: 'db', hasDbOverride: true });
    expect(await svc.readEffectiveEntries()).toEqual([]);

    // No-op save skips DB write.
    const noop = await svc.save({ items: [] }, 7);
    expect(noop.changed).toBe(false);
    expect(mem.getWrites()).toBe(1);

    // Save canonicalizes order by (ruleId, monitorId).
    const saved = await svc.save({ items: [sampleA, sampleB] }, 7);
    expect(saved.changed).toBe(true);
    expect(saved.bindings.items).toEqual([sampleB, sampleA]);

    // Reset deletes DB row and falls back to env.
    const reset = await svc.reset();
    expect(reset).toEqual({ bindings: { items: [sampleA], source: 'env', hasDbOverride: false }, changed: true });
    expect(mem.getDeletes()).toBe(1);
    const resetAgain = await svc.reset();
    expect(resetAgain.changed).toBe(false);
    expect(mem.getDeletes()).toBe(1);
  });

  it('rejects malformed payloads, duplicates, invalid bound metrics, and (ruleId, monitorInstance) collisions', async () => {
    const mem = createMemoryPool({
      liveMonitors: [
        { monitor_id: 101, app: 'mysql', host: '10.0.0.1', port: 3306 },
        { monitor_id: 201, app: 'mysql', host: '10.0.0.1', port: 3306 },
      ],
    });
    const svc = new AlertRuleBindingsService(() => mem.pool, () => ({}));

    await expect(svc.save([], 1)).rejects.toMatchObject({ code: 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', status: 400 });
    await expect(svc.save({ items: [], extra: true }, 1)).rejects.toMatchObject({ code: 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', status: 400 });
    await expect(svc.save({ items: [{ ...sampleA, unknown: 1 }] }, 1)).rejects.toMatchObject({ code: 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', status: 400 });
    await expect(svc.save({ items: [sampleA, sampleA] }, 1)).rejects.toMatchObject({ code: 'HERTZBEAT_ALERT_RULE_BINDINGS_DUPLICATE', status: 400 });
    await expect(svc.save({ items: [{ ...sampleA, metricId: 'mysql.does_not_exist' }] }, 1))
      .rejects.toMatchObject({ code: 'HERTZBEAT_ALERT_RULE_METRIC_INVALID', status: 400 });
    await expect(svc.save({ items: [sampleA, { ...sampleA, monitorId: 201 }] }, 1))
      .rejects.toMatchObject({ code: 'HERTZBEAT_ALERT_RULE_BINDINGS_CONFLICT', status: 400 });
    expect(mem.getWrites()).toBe(0);
  });

  it('allows save() and reset() to recover from a corrupt DB row and fails closed on strict monitor ID reads', async () => {
    const mem = createMemoryPool({ initial: '{corrupt-json' });
    const svc = new AlertRuleBindingsService(() => mem.pool, () => ({}));
    expect(await svc.readBoundMonitorIdsStrict(mem.pool)).toEqual({ ok: false, reason: 'invalid' });
    await expect(svc.getPublic()).rejects.toBeInstanceOf(AlertRuleBindingsError);

    const saved = await svc.save({ items: [sampleA] }, 1);
    expect(saved.changed).toBe(true);
    expect(await svc.readBoundMonitorIdsStrict(mem.pool)).toEqual({ ok: true, ids: new Set([101]) });

    mem.setStored('{still-corrupt');
    const reset = await svc.reset();
    expect(reset).toEqual({ bindings: { items: [], source: 'none', hasDbOverride: false }, changed: true });

    const broken = createMemoryPool({ failConfig: true });
    const brokenSvc = new AlertRuleBindingsService(() => broken.pool, () => ({}));
    expect(await brokenSvc.readBoundMonitorIdsStrict(broken.pool)).toEqual({ ok: false, reason: 'unavailable' });

    const nullPoolSvc = new AlertRuleBindingsService(() => null, () => ({}));
    expect(await nullPoolSvc.readBoundMonitorIdsStrict()).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('aborts reset() without deleting the DB row when env fallback is malformed, and fails closed on malformed platform alerts', async () => {
    const mem = createMemoryPool({ initial: JSON.stringify([sampleA]) });
    const badEnvSvc = new AlertRuleBindingsService(() => mem.pool, () => ({
      SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS: '{bad-env',
      SLIDE_HERTZBEAT_PLATFORM_ALERTS: '{bad-platform',
    }));
    await expect(badEnvSvc.reset()).rejects.toMatchObject({ code: 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', status: 503 });
    expect(mem.getDeletes()).toBe(0);
    expect(mem.getStored()).toBe(JSON.stringify([sampleA]));

    // Non-empty save fails closed when platform alerts JSON is malformed; empty override still succeeds.
    await expect(badEnvSvc.save({ items: [sampleA] }, 1))
      .rejects.toMatchObject({ code: 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', status: 503 });
    const cleared = await badEnvSvc.save({ items: [] }, 1);
    expect(cleared.bindings).toEqual({ items: [], source: 'db', hasDbOverride: true });
  });

  it('hits 5s TTL cache when passed the default pool, bypasses cache for distinct executors, and returns defensive clones', async () => {
    const mem = createMemoryPool({ initial: JSON.stringify([sampleA]) });
    const other = createMemoryPool({ initial: JSON.stringify([sampleB]) });
    const svc = new AlertRuleBindingsService(() => mem.pool, () => ({}));
    const first = await svc.readEffectiveEntries(mem.pool);
    (first as unknown as Array<{ ruleId: number }>)[0].ruleId = 9999;
    const second = await svc.readEffectiveEntries(mem.pool);
    expect(second).toEqual([sampleA]);
    expect(mem.getConfigReads()).toBe(1);

    const txRead = await svc.readEffectiveEntries(other.pool);
    expect(txRead).toEqual([sampleB]);
    expect(other.getConfigReads()).toBe(1);
    // Default cache untouched.
    expect(await svc.readEffectiveEntries(mem.pool)).toEqual([sampleA]);
    expect(mem.getConfigReads()).toBe(1);
  });

  it('prevents a stale in-flight read from overwriting cache populated by save()', async () => {
    let releaseRead!: () => void;
    const readBlocked = new Promise<void>((r) => { releaseRead = r; });
    let firstRead = true;
    const execute: HertzBeatConfigExecutor['execute'] = vi.fn(async (sql: string, values: unknown[] = []): Promise<[any, unknown?]> => {
      if (sql.includes('SELECT config_value FROM system_config') && values[0] === ALERT_RULE_BINDINGS_CONFIG_KEY) {
        if (firstRead) {
          firstRead = false;
          await readBlocked;
          return [[], []];
        }
        return [[], []];
      }
      if (sql.includes('INSERT INTO system_config')) return [{ affectedRows: 1 }, []];
      return [[], []];
    });
    const svc = new AlertRuleBindingsService(() => ({ execute }), () => ({}));
    const inflight = svc.readEffectiveEntries();
    await svc.save({ items: [sampleA] }, 1);
    releaseRead();
    expect(await inflight).toEqual([]);
    // Cached entry must still be [sampleA], not the stale [] from inflight.
    expect(await svc.readEffectiveEntries()).toEqual([sampleA]);
  });
});

describe('alert-rule-bindings HTTP routes', () => {
  const baseConfigService = {
    getPublic: vi.fn(),
    save: vi.fn(),
    testConnection: vi.fn(),
  };

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('enforces RBAC, rejects service/bounded actors, preserves 503 code, and writes symmetric audit entries', async () => {
    let actor: ActorContext | undefined;
    const mem = createMemoryPool();
    const bindingsSvc = new AlertRuleBindingsService(() => mem.pool, () => ({}));
    const auditSpy = vi.spyOn(auditLogManager, 'logConfigChange').mockResolvedValue(undefined as any);
    const app = Fastify();
    await registerHttpSecurity(app, { NODE_ENV: 'production', CORS_ORIGINS: 'https://slide.example.com' });
    registerHertzBeatConfigRoutes(
      app,
      async (req) => { (req as any).user = actor; },
      baseConfigService as any,
      bindingsSvc,
    );

    const path = '/api/monitoring/hertzbeat/alert-rule-bindings';
    try {
      actor = undefined;
      expect((await app.inject({ method: 'GET', url: path })).statusCode).toBe(401);

      actor = { userId: 2, username: 'svc', roles: ['admin'], permissions: ['*'], instanceScopes: {}, sessionVersion: 1, requestId: 'r', principalKind: 'service' };
      expect((await app.inject({ method: 'GET', url: path })).statusCode).toBe(403);

      actor = { userId: 3, username: 'bounded', roles: ['admin'], permissions: ['*'], instanceScopes: {}, sessionVersion: 1, requestId: 'r', resourceBoundary: { instanceIds: [1], serverIds: [], networkDeviceIds: [] } };
      expect((await app.inject({ method: 'GET', url: path })).statusCode).toBe(403);

      actor = { userId: 4, username: 'viewer', roles: ['viewer'], permissions: ['config:view'], instanceScopes: {}, sessionVersion: 1, requestId: 'r' };
      const getRes = await app.inject({ method: 'GET', url: path });
      expect(getRes.statusCode).toBe(200);
      expect(getRes.headers['cache-control']).toBe('private, no-store');
      expect((await app.inject({ method: 'PUT', url: path, payload: { items: [] } })).statusCode).toBe(403);
      expect((await app.inject({ method: 'DELETE', url: path })).statusCode).toBe(403);

      actor = { userId: 5, username: 'ops', roles: ['operator'], permissions: ['config:manage'], instanceScopes: {}, sessionVersion: 1, requestId: 'r' };
      const putRes = await app.inject({
        method: 'PUT',
        url: path,
        payload: { items: [{ ruleId: 1, monitorId: 42, metricId: 'mysql.availability', verifiedFromMs: 1 }] },
      });
      expect(putRes.statusCode).toBe(200);
      expect(auditSpy).toHaveBeenLastCalledWith(expect.objectContaining({
        configKey: ALERT_RULE_BINDINGS_CONFIG_KEY,
        newValue: { count: 1 },
      }));

      const delRes = await app.inject({ method: 'DELETE', url: path });
      expect(delRes.statusCode).toBe(200);
      expect(auditSpy).toHaveBeenLastCalledWith(expect.objectContaining({
        configKey: ALERT_RULE_BINDINGS_CONFIG_KEY,
        newValue: { reset: true, source: 'none' },
      }));

      const badRes = await app.inject({ method: 'PUT', url: path, payload: { items: 'nope' } });
      expect(badRes.statusCode).toBe(400);
      expect(auditSpy).toHaveBeenLastCalledWith(expect.objectContaining({
        configKey: ALERT_RULE_BINDINGS_CONFIG_KEY,
        result: 'failure',
        errorMessage: 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID',
      }));
    } finally {
      await app.close();
    }

    // Verify PUBLIC_5XX_ERROR_CODES preserves both 503 error codes under production security middleware.
    const app503 = Fastify();
    await registerHttpSecurity(app503, { NODE_ENV: 'production', CORS_ORIGINS: 'https://slide.example.com' });
    const brokenSvc = new AlertRuleBindingsService(() => null, () => ({}));
    registerHertzBeatConfigRoutes(
      app503,
      async (req) => { (req as any).user = { userId: 5, username: 'ops', roles: ['operator'], permissions: ['config:view'], instanceScopes: {}, sessionVersion: 1, requestId: 'r' }; },
      baseConfigService as any,
      brokenSvc,
    );
    try {
      const res503 = await app503.inject({ method: 'GET', url: path });
      expect(res503.statusCode).toBe(503);
      expect(res503.json()).toEqual({ error: 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE' });
    } finally {
      await app503.close();
    }

    const appCorrupt = Fastify();
    await registerHttpSecurity(appCorrupt, { NODE_ENV: 'production', CORS_ORIGINS: 'https://slide.example.com' });
    const corruptMem = createMemoryPool({ initial: '{corrupt' });
    const corruptSvc = new AlertRuleBindingsService(() => corruptMem.pool, () => ({}));
    registerHertzBeatConfigRoutes(
      appCorrupt,
      async (req) => { (req as any).user = { userId: 5, username: 'ops', roles: ['operator'], permissions: ['config:view'], instanceScopes: {}, sessionVersion: 1, requestId: 'r' }; },
      baseConfigService as any,
      corruptSvc,
    );
    try {
      const resCorrupt = await appCorrupt.inject({ method: 'GET', url: path });
      expect(resCorrupt.statusCode).toBe(503);
      expect(resCorrupt.json()).toEqual({ error: 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID' });

      corruptMem.setStored(null);
      const badEnvApp = Fastify();
      await registerHttpSecurity(badEnvApp, { NODE_ENV: 'production', CORS_ORIGINS: 'https://slide.example.com' });
      const badEnvSvc = new AlertRuleBindingsService(() => corruptMem.pool, () => ({
        SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS: '{bad-env',
      }));
      registerHertzBeatConfigRoutes(
        badEnvApp,
        async (req) => { (req as any).user = { userId: 5, username: 'ops', roles: ['operator'], permissions: ['config:view'], instanceScopes: {}, sessionVersion: 1, requestId: 'r' }; },
        baseConfigService as any,
        badEnvSvc,
      );
      try {
        const resBadEnv = await badEnvApp.inject({ method: 'GET', url: path });
        expect(resBadEnv.statusCode).toBe(503);
        expect(resBadEnv.json()).toEqual({ error: 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID' });
      } finally {
        await badEnvApp.close();
      }
    } finally {
      await appCorrupt.close();
    }
  });
});
