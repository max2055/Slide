import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDeferred } from '../../tests/helpers/index.js';
import type { ActorContext } from '../auth/actor-context.js';
import {
  applyDbAgentEnvOverrides, RUNTIME_SETTINGS_CONFIG_KEY, RuntimeSettingsError, RuntimeSettingsService, type RuntimeSettingsExecutor,
} from './runtime-settings-service.js';
import { registerRuntimeSettingsRoutes } from './runtime-settings-routes.js';
import { registerHttpSecurity } from '../security/http-security.js';
import { resolveRuntimePolicy, runtimeSpec } from '../adapter/runtime-policy.js';

function createMemoryExecutor() {
  const store = new Map<string, string>();
  const execute = vi.fn(async (sql: string, values?: unknown[]): Promise<[unknown, unknown]> => {
    if (sql.startsWith('SELECT config_value')) { const k = String(values?.[0]); return [store.has(k) ? [{ config_value: store.get(k) }] : [], undefined]; }
    if (sql.startsWith('INSERT INTO system_config')) { store.set(String(values?.[0]), String(values?.[1])); return [{ affectedRows: 1 }, undefined]; }
    if (sql.startsWith('DELETE FROM system_config')) { store.delete(String(values?.[0])); return [{ affectedRows: 1 }, undefined]; }
    throw new Error(`Unexpected SQL: ${sql}`);
  });
  return { store, execute, executor: { execute } as RuntimeSettingsExecutor };
}

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
  vi.restoreAllMocks();
});

describe('RuntimeSettingsService', () => {
  it('merges db > env > default across all 13 keys, supports clearing overrides with null, and resets all', async () => {
    const { executor, store } = createMemoryExecutor();
    const env: NodeJS.ProcessEnv = { SLIDE_MEMORY_RETRIEVAL_MAX_COUNT: '8', AGENT_RUN_TIMEOUT_MS: '90000', SESSION_RETENTION_DAYS: '14' };
    const svc = new RuntimeSettingsService(() => executor, () => env, () => 1_000);

    const initial = await svc.getSnapshot();
    expect(initial).toMatchObject({
      hasStoredOverrides: false,
      effective: { memoryRetrievalMaxCount: 8, memoryRetrievalMaxTokens: 4096, agentRunTimeoutMs: 90_000, sessionRetentionDays: 14, sessionMaxMessages: 2000 },
      sources: { memoryRetrievalMaxCount: 'env', memoryRetrievalMaxTokens: 'default', agentRunTimeoutMs: 'env', sessionRetentionDays: 'env', sessionMaxMessages: 'default' },
    });

    const onChange = vi.fn();
    svc.onChange(onChange);
    const saved = await svc.save({
      memoryPipelineEnabled: true, memoryWorkspaceId: 'ws-ops-01', memoryRetrievalMaxCount: 12, agentLongChat: true,
      agentChatRunTimeoutMs: 600_000, agentMaxIterations: 250, agentLoopThreshold: 9, llmTimeoutS: 180, streamIdleTimeoutS: 45,
      sessionRetentionDays: 90, sessionMaxMessages: 5000,
    }, 1);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(saved.changedFields).toHaveLength(11);
    expect(saved.snapshot).toMatchObject({ hasStoredOverrides: true, effective: { memoryRetrievalMaxCount: 12 }, sources: { memoryRetrievalMaxCount: 'db', agentRunTimeoutMs: 'env' } });
    expect(store.has(RUNTIME_SETTINGS_CONFIG_KEY)).toBe(true);

    const cleared = await svc.save({ memoryRetrievalMaxCount: null }, 1);
    expect(cleared.changedFields).toEqual(['memoryRetrievalMaxCount']);
    expect(cleared.snapshot).toMatchObject({ effective: { memoryRetrievalMaxCount: 8 }, sources: { memoryRetrievalMaxCount: 'env', sessionRetentionDays: 'db' } });

    const reset = await svc.resetAll();
    expect(reset.snapshot).toMatchObject({ hasStoredOverrides: false, effective: { sessionRetentionDays: 14 } });
    expect(store.has(RUNTIME_SETTINGS_CONFIG_KEY)).toBe(false);
  });

  it('validates types, bounds, unknown keys, workspace ID, and long-chat iterations (P1-1)', async () => {
    const { executor } = createMemoryExecutor();
    const svc = new RuntimeSettingsService(() => executor, () => ({}));
    await expect(svc.save({ unknownKey: 1 }, 1)).rejects.toMatchObject({ code: 'RUNTIME_SETTINGS_INVALID', status: 400 });
    for (const [payload, field] of [
      [{ memoryRetrievalMaxCount: 21 }, 'memoryRetrievalMaxCount'], [{ memoryRetrievalMaxTokens: -1 }, 'memoryRetrievalMaxTokens'],
      [{ agentRunTimeoutMs: 1000 }, 'agentRunTimeoutMs'], [{ agentMaxIterations: 1001 }, 'agentMaxIterations'],
      [{ agentLoopThreshold: 0 }, 'agentLoopThreshold'], [{ llmTimeoutS: 3601 }, 'llmTimeoutS'],
      [{ sessionRetentionDays: 36501 }, 'sessionRetentionDays'], [{ sessionMaxMessages: 5 }, 'sessionMaxMessages'],
      [{ memoryWorkspaceId: 'bad\nws' }, 'memoryWorkspaceId'],
    ] as const) {
      await expect(svc.save(payload, 1)).rejects.toMatchObject({ field });
    }
    await expect(svc.save({ memoryPipelineEnabled: true }, 1)).rejects.toBeInstanceOf(RuntimeSettingsError);
    await expect(svc.save({ memoryPipelineEnabled: true }, 1)).rejects.toMatchObject({ code: 'MEMORY_WORKSPACE_ID_REQUIRED', status: 400 });

    await expect(svc.save({ agentMaxIterations: 250 }, 1)).rejects.toMatchObject({ code: 'AGENT_MAX_ITERATIONS_REQUIRES_LONG_CHAT', status: 400, field: 'agentMaxIterations' });
    await svc.save({ agentLongChat: true, agentMaxIterations: 250 }, 1);
    await expect(svc.save({ agentLongChat: false }, 1)).rejects.toMatchObject({ code: 'AGENT_MAX_ITERATIONS_REQUIRES_LONG_CHAT', status: 400, field: 'agentMaxIterations' });
    expect((await svc.save({ agentLongChat: false, agentMaxIterations: 150 }, 1)).snapshot.effective.agentMaxIterations).toBe(150);
  });

  it('caches reads, fails open on absent/errored pool, preserves cache on failed save, guards stale reads, and serializes concurrent saves', async () => {
    let clock = 10_000;
    const { executor, execute } = createMemoryExecutor();
    let activePool: RuntimeSettingsExecutor | null = null;
    const svc = new RuntimeSettingsService(() => activePool, () => ({ SESSION_RETENTION_DAYS: '7' }), () => clock);

    expect((await svc.resolveSafe()).effective.sessionRetentionDays).toBe(7);
    expect(execute).not.toHaveBeenCalled();

    activePool = executor;
    await svc.save({ sessionRetentionDays: 60 }, 1);
    execute.mockClear();
    expect((await svc.resolveSafe()).effective.sessionRetentionDays).toBe(60);
    expect((await svc.resolveSafe()).effective.sessionRetentionDays).toBe(60);
    expect(execute).toHaveBeenCalledTimes(0);

    clock += 6_000;
    execute.mockRejectedValueOnce(new Error('db down'));
    expect((await svc.resolveSafe()).effective.sessionRetentionDays).toBe(60);

    await svc.save({ sessionRetentionDays: 90 }, 1);
    execute.mockRejectedValueOnce(new Error('transient'));
    await expect(svc.save({ sessionRetentionDays: 10 }, 1)).rejects.toMatchObject({ status: 503 });
    expect((await svc.resolveSafe()).effective.sessionRetentionDays).toBe(90);

    execute.mockClear();
    expect((await svc.save({ sessionRetentionDays: 90 }, 1)).changedFields).toEqual([]);
    expect(execute.mock.calls.some(([sql]) => /^(INSERT|DELETE)/.test(String(sql)))).toBe(false);

    clock += 10_000;
    const staleGate = createDeferred<[unknown, unknown]>();
    execute.mockImplementationOnce(() => staleGate.promise);
    const staleRead = svc.getSnapshot();
    await svc.save({ sessionRetentionDays: 120 }, 1);
    staleGate.resolve([[{ config_value: JSON.stringify({ sessionRetentionDays: 1 }) }], undefined]);
    await staleRead;
    expect((await svc.resolveSafe()).effective.sessionRetentionDays).toBe(120);

    await Promise.all([svc.save({ llmTimeoutS: 100 }, 1), svc.save({ streamIdleTimeoutS: 20 }, 1)]);
    expect((await svc.getSnapshot()).effective).toMatchObject({ llmTimeoutS: 100, streamIdleTimeoutS: 20 });
  });

  it('applyDbAgentEnvOverrides overlays DB keys onto runtime policy and reports legacy sub-5000ms env timeouts', async () => {
    const { executor } = createMemoryExecutor();
    const baseEnv: NodeJS.ProcessEnv = { AGENT_RUN_TIMEOUT_MS: '50000' };
    const svc = new RuntimeSettingsService(() => executor, () => baseEnv);
    expect(applyDbAgentEnvOverrides(baseEnv, await svc.getSnapshot())).toEqual({ env: baseEnv, overrides: undefined });

    await svc.save({ agentLongChat: true, agentChatRunTimeoutMs: 420_000, agentLoopThreshold: 11, llmTimeoutS: 120, streamIdleTimeoutS: 30 }, 1);
    const applied = applyDbAgentEnvOverrides(baseEnv, await svc.getSnapshot());
    const chatPolicy = resolveRuntimePolicy('chat', { env: applied.env, overrides: applied.overrides });
    expect(chatPolicy).toMatchObject({ longChat: true, runTimeoutMs: 420_000, llmTimeoutS: 120, streamIdleTimeoutS: 30, loopGuardThreshold: 11 });
    expect(runtimeSpec(chatPolicy)).toMatchObject({ llmTimeoutS: 120, streamIdleTimeoutS: 30, loopGuardThreshold: 11 });
    expect(resolveRuntimePolicy('cron', { env: applied.env, cronTimeoutSeconds: 90, overrides: applied.overrides })).toMatchObject({ runTimeoutMs: 90_000, llmTimeoutS: 90 });

    const legacySvc = new RuntimeSettingsService(() => createMemoryExecutor().executor, () => ({ AGENT_CHAT_RUN_TIMEOUT_MS: '2000', AGENT_RUN_TIMEOUT_MS: '1500' }));
    expect(await legacySvc.getSnapshot()).toMatchObject({
      effective: { agentChatRunTimeoutMs: 2000, agentRunTimeoutMs: 1500 },
      sources: { agentChatRunTimeoutMs: 'env', agentRunTimeoutMs: 'env' },
    });
    await expect(legacySvc.save({ agentChatRunTimeoutMs: 2000 }, 1)).rejects.toMatchObject({ status: 400, field: 'agentChatRunTimeoutMs' });
  });
});

describe('runtime-settings HTTP routes', () => {
  const baseActor: ActorContext = { userId: 1, username: 'ops', roles: ['viewer'], permissions: ['config:view'], instanceScopes: {}, sessionVersion: 1, requestId: 'req-1' };
  const buildApp = (actor: ActorContext, svc = new RuntimeSettingsService(() => createMemoryExecutor().executor, () => ({}))) => {
    const app = Fastify();
    apps.push(app);
    registerRuntimeSettingsRoutes(app, async (req: any) => { req.user = actor; }, svc);
    return app;
  };

  it('enforces config:view/config:manage, rejects service/bounded actors, sets private no-store, and preserves 503 code (P1-2)', async () => {
    const viewer = buildApp(baseActor);
    const getRes = await viewer.inject({ method: 'GET', url: '/api/config/runtime-settings' });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.headers['cache-control']).toBe('private, no-store');
    expect((await viewer.inject({ method: 'PUT', url: '/api/config/runtime-settings', payload: { sessionRetentionDays: 15 } })).statusCode).toBe(403);
    expect((await viewer.inject({ method: 'DELETE', url: '/api/config/runtime-settings' })).statusCode).toBe(403);

    expect((await buildApp({ ...baseActor, principalKind: 'service', permissions: ['*'] }).inject({ method: 'GET', url: '/api/config/runtime-settings' })).statusCode).toBe(403);
    expect((await buildApp({ ...baseActor, permissions: ['*'], resourceBoundary: { instanceIds: [1], serverIds: [], networkDeviceIds: [] } }).inject({ method: 'GET', url: '/api/config/runtime-settings' })).statusCode).toBe(403);

    const manager = buildApp({ ...baseActor, permissions: ['config:manage'] });
    const putRes = await manager.inject({ method: 'PUT', url: '/api/config/runtime-settings', payload: { sessionRetentionDays: 45 } });
    expect(putRes.statusCode).toBe(200);
    expect(putRes.json().effective.sessionRetentionDays).toBe(45);
    const delRes = await manager.inject({ method: 'DELETE', url: '/api/config/runtime-settings' });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json().effective.sessionRetentionDays).toBe(30);

    const secApp = Fastify();
    apps.push(secApp);
    await registerHttpSecurity(secApp, { NODE_ENV: 'production', CORS_ORIGINS: 'http://localhost:5173' });
    registerRuntimeSettingsRoutes(secApp, async (req: any) => { req.user = baseActor; }, new RuntimeSettingsService(() => null, () => ({})));
    const errRes = await secApp.inject({ method: 'GET', url: '/api/config/runtime-settings' });
    expect(errRes.statusCode).toBe(503);
    expect(errRes.json()).toEqual({ error: 'RUNTIME_SETTINGS_UNAVAILABLE' });
  });
});
