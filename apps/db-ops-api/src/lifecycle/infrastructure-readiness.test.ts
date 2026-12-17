import { afterEach, expect, it, vi } from 'vitest';
import { InfrastructureReadiness } from './infrastructure-readiness.js';
import { startupConfig } from './startup-config.js';
afterEach(() => vi.useRealTimers());
it('does not accumulate probes while the dependency is blocked', async () => {
  vi.useFakeTimers();
  const check = vi.fn(() => new Promise<boolean>(() => {}));
  const readiness = new InfrastructureReadiness(() => true, check);
  const probes = Promise.all([readiness.ready(), readiness.ready()]);
  await vi.advanceTimersByTimeAsync(3_001);
  expect(await probes).toEqual([false, false]); expect(check).toHaveBeenCalledOnce();
  const retry = readiness.ready(); await vi.advanceTimersByTimeAsync(3_001);
  expect(await retry).toBe(false); expect(check).toHaveBeenCalledOnce();
});
it('checks role state again after the dependency resolves', async () => {
  let ready = true;
  const probe = new InfrastructureReadiness(() => ready, async () => { ready = false; return true; });
  expect(await probe.ready()).toBe(false);
});
it('keeps optional features disabled, enforces HertzBeat takeover in production, rejects removed legacy monitoring flags, and logs only an allowlisted configuration summary', () => {
  expect(startupConfig({})).toEqual({ memoryPipelineEnabled: false,
    memoryWorkspaceConfigured: false, memoryRetrievalMaxCount: 5, memoryRetrievalMaxTokens: 4096,
    hertzBeatMonitoringConfigured: false });
  expect(startupConfig({ METRICS_COLLECTION_ENABLED: 'false', SLIDE_HERTZBEAT_MONITORING_CUTOVER: 'true' }))
    .toEqual({ memoryPipelineEnabled: false, memoryWorkspaceConfigured: false, memoryRetrievalMaxCount: 5, memoryRetrievalMaxTokens: 4096,
      hertzBeatMonitoringConfigured: false });
  const prodEnv = {
    NODE_ENV: 'production',
  };
  const config = startupConfig({ ...prodEnv, SLIDE_MEMORY_PIPELINE_ENABLED: 'true', SLIDE_MEMORY_WORKSPACE_ID: 'private-workspace',
    SLIDE_MEMORY_RETRIEVAL_MAX_COUNT: '3', SLIDE_MEMORY_RETRIEVAL_MAX_TOKENS: '512', JWT_SECRET_KEY: 'private-secret' });
  expect(config).toMatchObject({ memoryPipelineEnabled: true, memoryWorkspaceConfigured: true, memoryRetrievalMaxCount: 3,
    memoryRetrievalMaxTokens: 512, hertzBeatMonitoringConfigured: false });
  expect(JSON.stringify(config)).not.toContain('private');
  expect(startupConfig({ NODE_ENV: 'production' }))
    .toMatchObject({ hertzBeatMonitoringConfigured: false });
  expect(startupConfig({ NODE_ENV: 'production', SLIDE_ALLOW_MONITORING_UNCONFIGURED: 'true' }))
    .toMatchObject({ hertzBeatMonitoringConfigured: false });
  expect(() => startupConfig({ NODE_ENV: 'production', SLIDE_ALLOW_MONITORING_UNCONFIGURED: 'yes' }))
    .toThrow('HERTZBEAT_MONITORING_OPT_OUT_INVALID');
  expect(() => startupConfig({ SLIDE_MEMORY_PIPELINE_ENABLED: 'true' })).toThrow('MEMORY_WORKSPACE_ID_REQUIRED');
  expect(() => startupConfig({ ...prodEnv, METRICS_COLLECTION_ENABLED: 'true' })).toThrow('LEGACY_SLIDE_MONITORING_REMOVED');
  expect(() => startupConfig({ METRICS_COLLECTION_ENABLED: 'invalid' })).toThrow('LEGACY_SLIDE_MONITORING_REMOVED');
  expect(() => startupConfig({ ...prodEnv, SLIDE_HERTZBEAT_MONITORING_CUTOVER: 'false' })).toThrow('LEGACY_SLIDE_MONITORING_REMOVED');
  expect(() => startupConfig({ SLIDE_HERTZBEAT_MONITORING_CUTOVER: '1' })).toThrow('LEGACY_SLIDE_MONITORING_REMOVED');
  expect(() => startupConfig({ SLIDE_MEMORY_RETRIEVAL_MAX_TOKENS: '32769' })).toThrow('MEMORY_RETRIEVAL_LIMITS_INVALID');
});
