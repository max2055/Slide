import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../auth/actor-context.js';
import {
  applyDbAgentEnvOverrides,
  RUNTIME_SETTINGS_CONFIG_KEY,
  RuntimeSettingsError,
  RuntimeSettingsService,
  type RuntimeSettingsExecutor,
} from './runtime-settings-service.js';
import { registerRuntimeSettingsRoutes } from './runtime-settings-routes.js';
import { registerHttpSecurity } from '../security/http-security.js';
import { resolveRuntimePolicy, runtimeSpec } from '../adapter/runtime-policy.js';

function createMemoryExecutor() {
  const store = new Map<string, string>();
  const execute = vi.fn(async (sql: string, values?: unknown[]): Promise<[unknown, unknown]> => {
    if (sql.startsWith('SELECT config_value')) {
      const key = String(values?.[0]);
      return [store.has(key) ? [{ config_value: store.get(key) }] : [], undefined];
    }
    if (sql.startsWith('INSERT INTO system_config')) {
      store.set(String(values?.[0]), String(values?.[1]));
      return [{ affectedRows: 1 }, undefined];
    }
    if (sql.startsWith('DELETE FROM system_config')) {
      store.delete(String(values?.[0]));
      return [{ affectedRows: 1 }, undefined];
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  });
  return { store, execute, executor: { execute } as RuntimeSettingsExecutor };
}

describe('RuntimeSettingsService', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('merges db > env > default across all 13 keys and supports clearing overrides with null', async () => {
    const { executor, store } = createMemoryExecutor();
    const env: NodeJS.ProcessEnv = {
      SLIDE_MEMORY_RETRIEVAL_MAX_COUNT: '8',
      AGENT_RUN_TIMEOUT_MS: '90000',
      SESSION_RETENTION_DAYS: '14',
    };
    let clock = 1_000;
    const svc = new RuntimeSettingsService(() => executor, () => env, () => clock);

    const initial = await svc.getSnapshot();
    expect(initial.hasStoredOverrides).toBe(false);
    expect(initial.effective.memoryRetrievalMaxCount).toBe(8);
    expect(initial.sources.memoryRetrievalMaxCount).toBe('env');
    expect(initial.effective.memoryRetrievalMaxTokens).toBe(4096);
    expect(initial.sources.memoryRetrievalMaxTokens).toBe('default');
    expect(initial.effective.agentRunTimeoutMs).toBe(90_000);
    expect(initial.sources.agentRunTimeoutMs).toBe('env');
    expect(initial.effective.sessionRetentionDays).toBe(14);
    expect(initial.sources.sessionRetentionDays).toBe('env');
    expect(initial.effective.sessionMaxMessages).toBe(2000);
    expect(initial.sources.sessionMaxMessages).toBe('default');

    // Save overrides for multiple fields including explicit boolean false & workspace ID
    const onChange = vi.fn();
    svc.onChange(onChange);
    const saved = await svc.save({
      memoryPipelineEnabled: true,
      memoryWorkspaceId: 'ws-ops-01',
      memoryRetrievalMaxCount: 12,
      agentLongChat: true,
      agentChatRunTimeoutMs: 600_000,
      agentMaxIterations: 250,
      agentLoopThreshold: 9,
      llmTimeoutS: 180,
      streamIdleTimeoutS: 45,
      sessionRetentionDays: 90,
      sessionMaxMessages: 5000,
    }, 1);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(saved.changedFields).toHaveLength(11);
    expect(saved.snapshot.hasStoredOverrides).toBe(true);
    expect(saved.snapshot.sources.memoryRetrievalMaxCount).toBe('db');
    expect(saved.snapshot.effective.memoryRetrievalMaxCount).toBe(12);
    expect(saved.snapshot.sources.agentRunTimeoutMs).toBe('env');
    expect(store.has(RUNTIME_SETTINGS_CONFIG_KEY)).toBe(true);

    // Clear one key with null -> reverts to env
    const cleared = await svc.save({ memoryRetrievalMaxCount: null }, 1);
    expect(cleared.changedFields).toEqual(['memoryRetrievalMaxCount']);
    expect(cleared.snapshot.sources.memoryRetrievalMaxCount).toBe('env');
    expect(cleared.snapshot.effective.memoryRetrievalMaxCount).toBe(8);
    expect(cleared.snapshot.sources.sessionRetentionDays).toBe('db');

    // Reset all removes the system_config row
    const reset = await svc.resetAll();
    expect(reset.snapshot.hasStoredOverrides).toBe(false);
    expect(store.has(RUNTIME_SETTINGS_CONFIG_KEY)).toBe(false);
    expect(reset.snapshot.effective.sessionRetentionDays).toBe(14);
  });

  it('validates types, bounds, unknown keys, and requires workspace ID when memory pipeline is enabled', async () => {
    const { executor } = createMemoryExecutor();
    const svc = new RuntimeSettingsService(() => executor, () => ({}));

    await expect(svc.save({ unknownKey: 1 }, 1)).rejects.toMatchObject({ code: 'RUNTIME_SETTINGS_INVALID', status: 400 });
    await expect(svc.save({ memoryRetrievalMaxCount: 21 }, 1)).rejects.toMatchObject({ field: 'memoryRetrievalMaxCount' });
    await expect(svc.save({ memoryRetrievalMaxTokens: -1 }, 1)).rejects.toMatchObject({ field: 'memoryRetrievalMaxTokens' });
    await expect(svc.save({ agentRunTimeoutMs: 1000 }, 1)).rejects.toMatchObject({ field: 'agentRunTimeoutMs' });
    await expect(svc.save({ agentMaxIterations: 1001 }, 1)).rejects.toMatchObject({ field: 'agentMaxIterations' });
    await expect(svc.save({ agentLoopThreshold: 0 }, 1)).rejects.toMatchObject({ field: 'agentLoopThreshold' });
    await expect(svc.save({ llmTimeoutS: 3601 }, 1)).rejects.toMatchObject({ field: 'llmTimeoutS' });
    await expect(svc.save({ sessionRetentionDays: 36501 }, 1)).rejects.toMatchObject({ field: 'sessionRetentionDays' });
    await expect(svc.save({ sessionMaxMessages: 5 }, 1)).rejects.toMatchObject({ field: 'sessionMaxMessages' });
    await expect(svc.save({ memoryWorkspaceId: 'bad\nws' }, 1)).rejects.toMatchObject({ field: 'memoryWorkspaceId' });
    await expect(svc.save({ memoryPipelineEnabled: true }, 1)).rejects.toBeInstanceOf(RuntimeSettingsError);
    await expect(svc.save({ memoryPipelineEnabled: true }, 1)).rejects.toMatchObject({ code: 'MEMORY_WORKSPACE_ID_REQUIRED', status: 400 });
  });

  it('caches reads for 5s and resolveSafe fails open when pool is absent or errors', async () => {
    let clock = 10_000;
    const { executor, execute } = createMemoryExecutor();
    let activePool: RuntimeSettingsExecutor | null = null;
    const svc = new RuntimeSettingsService(() => activePool, () => ({ SESSION_RETENTION_DAYS: '7' }), () => clock);

    // No pool -> returns env defaults without throwing
    const noPool = await svc.resolveSafe();
    expect(noPool.effective.sessionRetentionDays).toBe(7);
    expect(execute).not.toHaveBeenCalled();

    // Pool connected -> caches 5s
    activePool = executor;
    await svc.save({ sessionRetentionDays: 60 }, 1);
    execute.mockClear();
    expect((await svc.resolveSafe()).effective.sessionRetentionDays).toBe(60);
    expect((await svc.resolveSafe()).effective.sessionRetentionDays).toBe(60);
    expect(execute).toHaveBeenCalledTimes(0); // populated by save

    clock += 6_000;
    execute.mockRejectedValueOnce(new Error('db down'));
    // Falls back to last cached override
    expect((await svc.resolveSafe()).effective.sessionRetentionDays).toBe(60);
  });

  it('applyDbAgentEnvOverrides only overlays DB-sourced keys and wires llmTimeoutS/streamIdleTimeoutS/loopGuardThreshold', async () => {
    const { executor } = createMemoryExecutor();
    const baseEnv: NodeJS.ProcessEnv = { AGENT_RUN_TIMEOUT_MS: '50000' };
    const svc = new RuntimeSettingsService(() => executor, () => baseEnv);

    const empty = applyDbAgentEnvOverrides(baseEnv, await svc.getSnapshot());
    expect(empty.env).toBe(baseEnv);
    expect(empty.overrides).toBeUndefined();

    await svc.save({
      agentLongChat: true,
      agentChatRunTimeoutMs: 420_000,
      agentLoopThreshold: 11,
      llmTimeoutS: 120,
      streamIdleTimeoutS: 30,
    }, 1);
    const applied = applyDbAgentEnvOverrides(baseEnv, await svc.getSnapshot());
    const chatPolicy = resolveRuntimePolicy('chat', { env: applied.env, overrides: applied.overrides });
    expect(chatPolicy.longChat).toBe(true);
    expect(chatPolicy.runTimeoutMs).toBe(420_000);
    expect(chatPolicy.llmTimeoutS).toBe(120);
    expect(chatPolicy.streamIdleTimeoutS).toBe(30);
    expect(chatPolicy.loopGuardThreshold).toBe(11);
    expect(runtimeSpec(chatPolicy)).toMatchObject({ llmTimeoutS: 120, streamIdleTimeoutS: 30, loopGuardThreshold: 11 });

    // Cron keeps job timeout as authoritative upper bound for llmTimeoutS
    const cronPolicy = resolveRuntimePolicy('cron', { env: applied.env, cronTimeoutSeconds: 90, overrides: applied.overrides });
    expect(cronPolicy.runTimeoutMs).toBe(90_000);
    expect(cronPolicy.llmTimeoutS).toBe(90);
  });

  it('rejects agentMaxIterations > 200 when agentLongChat is false, including toggling longChat off (P1-1)', async () => {
    const { executor } = createMemoryExecutor();
    const svc = new RuntimeSettingsService(() => executor, () => ({}));
    await expect(svc.save({ agentMaxIterations: 250 }, 1))
      .rejects.toMatchObject({ code: 'AGENT_MAX_ITERATIONS_REQUIRES_LONG_CHAT', status: 400, field: 'agentMaxIterations' });
    await svc.save({ agentLongChat: true, agentMaxIterations: 250 }, 1);
    await expect(svc.save({ agentLongChat: false }, 1))
      .rejects.toMatchObject({ code: 'AGENT_MAX_ITERATIONS_REQUIRES_LONG_CHAT', status: 400, field: 'agentMaxIterations' });
    // Lowering iterations alongside disabling longChat succeeds
    const ok = await svc.save({ agentLongChat: false, agentMaxIterations: 150 }, 1);
    expect(ok.snapshot.effective.agentMaxIterations).toBe(150);
  });

  it('preserves fail-open cache on failed save, guards stale reads with generation, serializes concurrent saves, and skips no-op writes (P1-4 / P2-7)', async () => {
    const { executor, execute } = createMemoryExecutor();
    let clock = 1_000;
    const svc = new RuntimeSettingsService(() => executor, () => ({}), () => clock);

    await svc.save({ sessionRetentionDays: 90 }, 1);
    // Transient DB error during save must preserve existing cache
    execute.mockRejectedValueOnce(new Error('transient'));
    await expect(svc.save({ sessionRetentionDays: 10 }, 1)).rejects.toMatchObject({ status: 503 });
    expect((await svc.resolveSafe()).effective.sessionRetentionDays).toBe(90);

    // No-op save performs no INSERT/DELETE
    execute.mockClear();
    const noop = await svc.save({ sessionRetentionDays: 90 }, 1);
    expect(noop.changedFields).toEqual([]);
    expect(execute.mock.calls.some(([sql]) => String(sql).startsWith('INSERT') || String(sql).startsWith('DELETE'))).toBe(false);

    // Stale read started before save must not overwrite cache
    clock += 10_000; // expire TTL
    let releaseRead!: (val: [unknown, unknown]) => void;
    execute.mockImplementationOnce(() => new Promise((r) => { releaseRead = r; }));
    const staleRead = svc.getSnapshot();
    await svc.save({ sessionRetentionDays: 120 }, 1);
    releaseRead([[{ config_value: JSON.stringify({ sessionRetentionDays: 1 }) }], undefined]);
    await staleRead;
    expect((await svc.resolveSafe()).effective.sessionRetentionDays).toBe(120);

    // Concurrent disjoint saves do not lose updates
    await Promise.all([
      svc.save({ llmTimeoutS: 100 }, 1),
      svc.save({ streamIdleTimeoutS: 20 }, 1),
    ]);
    const final = await svc.getSnapshot();
    expect(final.effective.llmTimeoutS).toBe(100);
    expect(final.effective.streamIdleTimeoutS).toBe(20);
  });
});

describe('runtime-settings HTTP routes', () => {
  function buildApp(actor: ActorContext) {
    const app = Fastify();
    const { executor } = createMemoryExecutor();
    const svc = new RuntimeSettingsService(() => executor, () => ({}));
    registerRuntimeSettingsRoutes(app, async (req: any) => { req.user = actor; }, svc);
    return app;
  }

  const baseActor: ActorContext = {
    userId: 1,
    username: 'ops',
    roles: ['viewer'],
    permissions: ['config:view'],
    instanceScopes: {},
    sessionVersion: 1,
    requestId: 'req-1',
  };

  it('enforces config:view / config:manage, rejects service & bounded actors, and sets private no-store', async () => {
    const viewer = buildApp(baseActor);
    const getRes = await viewer.inject({ method: 'GET', url: '/api/config/runtime-settings' });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.headers['cache-control']).toBe('private, no-store');
    expect((await viewer.inject({ method: 'PUT', url: '/api/config/runtime-settings', payload: { sessionRetentionDays: 15 } })).statusCode).toBe(403);
    expect((await viewer.inject({ method: 'DELETE', url: '/api/config/runtime-settings' })).statusCode).toBe(403);
    await viewer.close();

    const svcApp = buildApp({ ...baseActor, principalKind: 'service', permissions: ['*'] });
    expect((await svcApp.inject({ method: 'GET', url: '/api/config/runtime-settings' })).statusCode).toBe(403);
    await svcApp.close();

    const bounded = buildApp({ ...baseActor, permissions: ['*'], resourceBoundary: { instanceIds: [1], serverIds: [], networkDeviceIds: [] } });
    expect((await bounded.inject({ method: 'GET', url: '/api/config/runtime-settings' })).statusCode).toBe(403);
    await bounded.close();

    const manager = buildApp({ ...baseActor, permissions: ['config:manage'] });
    const putRes = await manager.inject({ method: 'PUT', url: '/api/config/runtime-settings', payload: { sessionRetentionDays: 45 } });
    expect(putRes.statusCode).toBe(200);
    expect(putRes.json().effective.sessionRetentionDays).toBe(45);
    const delRes = await manager.inject({ method: 'DELETE', url: '/api/config/runtime-settings' });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json().effective.sessionRetentionDays).toBe(30);
    await manager.close();
  });

  it('reports legacy sub-5000ms env timeouts as env source while still enforcing >= 5000ms on DB save', async () => {
    const { executor } = createMemoryExecutor();
    const svc = new RuntimeSettingsService(() => executor, () => ({
      AGENT_CHAT_RUN_TIMEOUT_MS: '2000',
      AGENT_RUN_TIMEOUT_MS: '1500',
    }));
    const snap = await svc.getSnapshot();
    expect(snap.effective.agentChatRunTimeoutMs).toBe(2000);
    expect(snap.sources.agentChatRunTimeoutMs).toBe('env');
    expect(snap.effective.agentRunTimeoutMs).toBe(1500);
    expect(snap.sources.agentRunTimeoutMs).toBe('env');
    await expect(svc.save({ agentChatRunTimeoutMs: 2000 }, 1)).rejects.toMatchObject({ status: 400, field: 'agentChatRunTimeoutMs' });
  });

  it('preserves RUNTIME_SETTINGS_UNAVAILABLE 503 code through registerHttpSecurity (P1-2)', async () => {
    const app = Fastify();
    await registerHttpSecurity(app, { NODE_ENV: 'production', CORS_ORIGINS: 'http://localhost:5173' });
    const unavailableSvc = new RuntimeSettingsService(() => null, () => ({}));
    registerRuntimeSettingsRoutes(app, async (req: any) => { req.user = baseActor; }, unavailableSvc);
    const res = await app.inject({ method: 'GET', url: '/api/config/runtime-settings' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'RUNTIME_SETTINGS_UNAVAILABLE' });
    await app.close();
  });
});
