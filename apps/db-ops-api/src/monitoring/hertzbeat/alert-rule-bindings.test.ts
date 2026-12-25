import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { auditLogManager } from '../../audit/audit-log.js';
import type { ActorContext } from '../../auth/actor-context.js';
import { registerHttpSecurity } from '../../security/http-security.js';
import { createTestActor } from '../../../tests/helpers/index.js';
import { ALERT_RULE_BINDINGS_CONFIG_KEY, AlertRuleBindingsError, AlertRuleBindingsService } from './alert-rule-bindings-service.js';
import { registerHertzBeatConfigRoutes } from './config-routes.js';
import type { HertzBeatConfigExecutor } from './config-service.js';

function createMemoryPool(options: {
  initial?: string | null;
  liveMonitors?: Array<{ monitor_id: number; app: string; monitor_host?: string | null; host: string; monitor_port?: number | null; port: number }>;
  failConfig?: boolean;
} = {}) {
  let [stored, writes, deletes, configReads]: [string | null, number, number, number] = [options.initial ?? null, 0, 0, 0];
  const liveMonitors = options.liveMonitors ?? [];
  const execute: HertzBeatConfigExecutor['execute'] = vi.fn(async (sql: string, values: unknown[] = []): Promise<[any, unknown?]> => {
    if (sql.includes('SELECT config_value FROM system_config')) {
      if (values[0] !== ALERT_RULE_BINDINGS_CONFIG_KEY) return [[], []];
      configReads += 1;
      if (options.failConfig) throw new Error('db down');
      return [stored === null ? [] : [{ config_value: stored }], []];
    }
    if (sql.includes('INSERT INTO system_config')) { if (options.failConfig) throw new Error('db down'); writes += 1; stored = String(values[1]); return [{ affectedRows: 1 }, []]; }
    if (sql.includes('DELETE FROM system_config')) { if (options.failConfig) throw new Error('db down'); deletes += 1; stored = null; return [{ affectedRows: 1 }, []]; }
    if (sql.includes('FROM database_instances')) {
      const ids = new Set(values.map(Number));
      return [liveMonitors.filter((m) => ids.has(m.monitor_id)).map((m) => ({ monitor_id: m.monitor_id, app: m.app, monitor_host: m.monitor_host ?? null, host: m.host, monitor_port: m.monitor_port ?? null, port: m.port })), []];
    }
    if (sql.includes('FROM servers') || sql.includes('FROM network_devices')) return [[], []];
    throw new Error(`Unexpected SQL: ${sql}`);
  });
  return { pool: { execute } as HertzBeatConfigExecutor, execute, getStored: () => stored, setStored: (v: string | null) => { stored = v; }, getWrites: () => writes, getDeletes: () => deletes, getConfigReads: () => configReads };
}

describe('AlertRuleBindingsService', () => {
  const sampleA = { ruleId: 10, monitorId: 101, metricId: 'mysql.availability', verifiedFromMs: 1_700_000_000_000 };
  const sampleB = { ruleId: 2, monitorId: 102, metricId: 'linux.availability', verifiedFromMs: 1_700_000_000_000 };

  it('resolves priority db > env > none, allows explicit empty DB override, and restores env on reset', async () => {
    const mem = createMemoryPool({ liveMonitors: [{ monitor_id: 101, app: 'mysql', host: '10.0.0.1', port: 3306 }, { monitor_id: 102, app: 'linux', host: '10.0.0.2', port: 22 }] });
    const svc = new AlertRuleBindingsService(() => mem.pool, () => ({ SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS: JSON.stringify([sampleA]) }));

    expect(await svc.getPublic()).toEqual({ items: [sampleA], source: 'env', hasDbOverride: false });
    expect(await svc.save({ items: [] }, 7)).toEqual({ bindings: { items: [], source: 'db', hasDbOverride: true }, changed: true, count: 0 });
    expect(await svc.getPublic()).toEqual({ items: [], source: 'db', hasDbOverride: true });
    expect(await svc.readEffectiveEntries()).toEqual([]);

    expect((await svc.save({ items: [] }, 7)).changed).toBe(false);
    expect(mem.getWrites()).toBe(1);

    const saved = await svc.save({ items: [sampleA, sampleB] }, 7);
    expect(saved.changed).toBe(true);
    expect(saved.bindings.items).toEqual([sampleB, sampleA]);

    expect(await svc.reset()).toEqual({ bindings: { items: [sampleA], source: 'env', hasDbOverride: false }, changed: true });
    expect(mem.getDeletes()).toBe(1);
    expect((await svc.reset()).changed).toBe(false);
    expect(mem.getDeletes()).toBe(1);
  });

  it('rejects malformed payloads, duplicates, invalid bound metrics, and (ruleId, monitorInstance) collisions', async () => {
    const mem = createMemoryPool({ liveMonitors: [{ monitor_id: 101, app: 'mysql', host: '10.0.0.1', port: 3306 }, { monitor_id: 201, app: 'mysql', host: '10.0.0.1', port: 3306 }] });
    const svc = new AlertRuleBindingsService(() => mem.pool, () => ({}));

    for (const [payload, code] of [
      [[], 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID'],
      [{ items: [], extra: true }, 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID'],
      [{ items: [{ ...sampleA, unknown: 1 }] }, 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID'],
      [{ items: [sampleA, sampleA] }, 'HERTZBEAT_ALERT_RULE_BINDINGS_DUPLICATE'],
      [{ items: [{ ...sampleA, metricId: 'mysql.does_not_exist' }] }, 'HERTZBEAT_ALERT_RULE_METRIC_INVALID'],
      [{ items: [sampleA, { ...sampleA, monitorId: 201 }] }, 'HERTZBEAT_ALERT_RULE_BINDINGS_CONFLICT'],
    ] as const) {
      await expect(svc.save(payload, 1)).rejects.toMatchObject({ code, status: 400 });
    }
    expect(mem.getWrites()).toBe(0);
  });

  it('allows save() and reset() to recover from a corrupt DB row and fails closed on strict monitor ID reads', async () => {
    const mem = createMemoryPool({ initial: '{corrupt-json' });
    const svc = new AlertRuleBindingsService(() => mem.pool, () => ({}));
    expect(await svc.readBoundMonitorIdsStrict(mem.pool)).toEqual({ ok: false, reason: 'invalid' });
    await expect(svc.getPublic()).rejects.toBeInstanceOf(AlertRuleBindingsError);

    expect((await svc.save({ items: [sampleA] }, 1)).changed).toBe(true);
    expect(await svc.readBoundMonitorIdsStrict(mem.pool)).toEqual({ ok: true, ids: new Set([101]) });

    mem.setStored('{still-corrupt');
    expect(await svc.reset()).toEqual({ bindings: { items: [], source: 'none', hasDbOverride: false }, changed: true });

    const broken = createMemoryPool({ failConfig: true });
    expect(await new AlertRuleBindingsService(() => broken.pool, () => ({})).readBoundMonitorIdsStrict(broken.pool)).toEqual({ ok: false, reason: 'unavailable' });
    expect(await new AlertRuleBindingsService(() => null, () => ({})).readBoundMonitorIdsStrict()).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('aborts reset() without deleting the DB row when env fallback is malformed, and fails closed on malformed platform alerts', async () => {
    const mem = createMemoryPool({ initial: JSON.stringify([sampleA]) });
    const badEnvSvc = new AlertRuleBindingsService(() => mem.pool, () => ({ SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS: '{bad-env', SLIDE_HERTZBEAT_PLATFORM_ALERTS: '{bad-platform' }));
    await expect(badEnvSvc.reset()).rejects.toMatchObject({ code: 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', status: 503 });
    expect(mem.getDeletes()).toBe(0);
    expect(mem.getStored()).toBe(JSON.stringify([sampleA]));

    await expect(badEnvSvc.save({ items: [sampleA] }, 1)).rejects.toMatchObject({ code: 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', status: 503 });
    expect((await badEnvSvc.save({ items: [] }, 1)).bindings).toEqual({ items: [], source: 'db', hasDbOverride: true });
  });

  it('hits 5s TTL cache when passed the default pool, bypasses cache for distinct executors, and returns defensive clones', async () => {
    const [mem, other] = [createMemoryPool({ initial: JSON.stringify([sampleA]) }), createMemoryPool({ initial: JSON.stringify([sampleB]) })];
    const svc = new AlertRuleBindingsService(() => mem.pool, () => ({}));
    const first = await svc.readEffectiveEntries(mem.pool);
    (first as unknown as Array<{ ruleId: number }>)[0].ruleId = 9999;
    expect(await svc.readEffectiveEntries(mem.pool)).toEqual([sampleA]);
    expect(mem.getConfigReads()).toBe(1);

    expect(await svc.readEffectiveEntries(other.pool)).toEqual([sampleB]);
    expect(other.getConfigReads()).toBe(1);
    expect(await svc.readEffectiveEntries(mem.pool)).toEqual([sampleA]);
    expect(mem.getConfigReads()).toBe(1);
  });

  it('prevents a stale in-flight read from overwriting cache populated by save()', async () => {
    let releaseRead!: () => void;
    const readBlocked = new Promise<void>((r) => { releaseRead = r; });
    let firstRead = true;
    const execute: HertzBeatConfigExecutor['execute'] = vi.fn(async (sql: string, values: unknown[] = []): Promise<[any, unknown?]> => {
      if (sql.includes('SELECT config_value FROM system_config') && values[0] === ALERT_RULE_BINDINGS_CONFIG_KEY && firstRead) {
        firstRead = false;
        await readBlocked;
      }
      return [sql.includes('INSERT INTO system_config') ? { affectedRows: 1 } : [], []];
    });
    const svc = new AlertRuleBindingsService(() => ({ execute }), () => ({}));
    const inflight = svc.readEffectiveEntries();
    await svc.save({ items: [sampleA] }, 1);
    releaseRead();
    expect(await inflight).toEqual([]);
    expect(await svc.readEffectiveEntries()).toEqual([sampleA]);
  });
});

describe('alert-rule-bindings HTTP routes', () => {
  const baseConfigService = { getPublic: vi.fn(), save: vi.fn(), testConnection: vi.fn() };
  const path = '/api/monitoring/hertzbeat/alert-rule-bindings';
  beforeEach(() => vi.restoreAllMocks());

  async function withSecApp(svc: AlertRuleBindingsService, getActor: () => ActorContext | undefined, fn: (app: ReturnType<typeof Fastify>) => Promise<void>) {
    const app = Fastify();
    await registerHttpSecurity(app, { NODE_ENV: 'production', CORS_ORIGINS: 'https://slide.example.com' });
    registerHertzBeatConfigRoutes(app, async (req) => { (req as any).user = getActor(); }, baseConfigService as any, svc);
    try { await fn(app); } finally { await app.close(); }
  }

  it('enforces RBAC, rejects service/bounded actors, preserves 503 code, and writes symmetric audit entries', async () => {
    let actor: ActorContext | undefined;
    const mem = createMemoryPool();
    const auditSpy = vi.spyOn(auditLogManager, 'logConfigChange').mockResolvedValue(undefined as any);
    const opsViewer = createTestActor({ userId: 5, username: 'ops', roles: ['operator'], permissions: ['config:view'], requestId: 'r' });

    await withSecApp(new AlertRuleBindingsService(() => mem.pool, () => ({})), () => actor, async (app) => {
      actor = undefined;
      expect((await app.inject({ method: 'GET', url: path })).statusCode).toBe(401);

      actor = createTestActor({ userId: 2, username: 'svc', principalKind: 'service', requestId: 'r' });
      expect((await app.inject({ method: 'GET', url: path })).statusCode).toBe(403);

      actor = createTestActor({ userId: 3, username: 'bounded', requestId: 'r', resourceBoundary: { instanceIds: [1], serverIds: [], networkDeviceIds: [] } });
      expect((await app.inject({ method: 'GET', url: path })).statusCode).toBe(403);

      actor = createTestActor({ userId: 4, username: 'viewer', roles: ['viewer'], permissions: ['config:view'], requestId: 'r' });
      const getRes = await app.inject({ method: 'GET', url: path });
      expect(getRes.statusCode).toBe(200);
      expect(getRes.headers['cache-control']).toBe('private, no-store');
      expect((await app.inject({ method: 'PUT', url: path, payload: { items: [] } })).statusCode).toBe(403);
      expect((await app.inject({ method: 'DELETE', url: path })).statusCode).toBe(403);

      actor = createTestActor({ userId: 5, username: 'ops', roles: ['operator'], permissions: ['config:manage'], requestId: 'r' });
      expect((await app.inject({ method: 'PUT', url: path, payload: { items: [{ ruleId: 1, monitorId: 42, metricId: 'mysql.availability', verifiedFromMs: 1 }] } })).statusCode).toBe(200);
      expect(auditSpy).toHaveBeenLastCalledWith(expect.objectContaining({ configKey: ALERT_RULE_BINDINGS_CONFIG_KEY, newValue: { count: 1 } }));

      expect((await app.inject({ method: 'DELETE', url: path })).statusCode).toBe(200);
      expect(auditSpy).toHaveBeenLastCalledWith(expect.objectContaining({ configKey: ALERT_RULE_BINDINGS_CONFIG_KEY, newValue: { reset: true, source: 'none' } }));

      expect((await app.inject({ method: 'PUT', url: path, payload: { items: 'nope' } })).statusCode).toBe(400);
      expect(auditSpy).toHaveBeenLastCalledWith(expect.objectContaining({ configKey: ALERT_RULE_BINDINGS_CONFIG_KEY, result: 'failure', errorMessage: 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID' }));
    });

    const corruptMem = createMemoryPool({ initial: '{corrupt' });
    for (const [svc, expectedError] of [
      [new AlertRuleBindingsService(() => null, () => ({})), 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE'],
      [new AlertRuleBindingsService(() => corruptMem.pool, () => ({})), 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID'],
      [new AlertRuleBindingsService(() => createMemoryPool().pool, () => ({ SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS: '{bad-env' })), 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID'],
    ] as const) {
      await withSecApp(svc, () => opsViewer, async (app) => {
        const res = await app.inject({ method: 'GET', url: path });
        expect(res.statusCode).toBe(503);
        expect(res.json()).toEqual({ error: expectedError });
      });
    }
  });
});
