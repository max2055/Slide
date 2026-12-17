import { DEFAULT_RETRIEVAL_LIMITS } from '@slide/agent-core';

/** Only this allowlisted summary may be logged; workspace identifiers and monitoring tokens stay private. */
export function startupConfig(env: NodeJS.ProcessEnv = process.env) {
  if (env.METRICS_COLLECTION_ENABLED !== undefined && env.METRICS_COLLECTION_ENABLED !== 'false') {
    throw new Error('LEGACY_SLIDE_MONITORING_REMOVED');
  }
  if (env.SLIDE_HERTZBEAT_MONITORING_CUTOVER !== undefined && env.SLIDE_HERTZBEAT_MONITORING_CUTOVER !== 'true') {
    throw new Error('LEGACY_SLIDE_MONITORING_REMOVED');
  }
  const allowUnconfigured = env.SLIDE_ALLOW_MONITORING_UNCONFIGURED;
  if (allowUnconfigured !== undefined && allowUnconfigured !== 'true' && allowUnconfigured !== 'false') {
    throw new Error('HERTZBEAT_MONITORING_OPT_OUT_INVALID');
  }
  const value = env.SLIDE_MEMORY_PIPELINE_ENABLED;
  if (value !== undefined && value !== 'true' && value !== 'false') throw new Error('MEMORY_PIPELINE_ENABLED_INVALID');
  const memoryPipelineEnabled = value === 'true';
  if (memoryPipelineEnabled && !env.SLIDE_MEMORY_WORKSPACE_ID?.trim()) throw new Error('MEMORY_WORKSPACE_ID_REQUIRED');
  const limits = {
    maxCount: Number(env.SLIDE_MEMORY_RETRIEVAL_MAX_COUNT ?? DEFAULT_RETRIEVAL_LIMITS.maxCount),
    maxTokens: Number(env.SLIDE_MEMORY_RETRIEVAL_MAX_TOKENS ?? DEFAULT_RETRIEVAL_LIMITS.maxTokens),
  };
  if (!Number.isSafeInteger(limits.maxCount) || limits.maxCount < 0 || limits.maxCount > 20
    || !Number.isSafeInteger(limits.maxTokens) || limits.maxTokens < 0 || limits.maxTokens > 32768) throw new Error('MEMORY_RETRIEVAL_LIMITS_INVALID');
  return {
    memoryPipelineEnabled,
    memoryWorkspaceConfigured: !!env.SLIDE_MEMORY_WORKSPACE_ID?.trim(),
    memoryRetrievalMaxCount: limits.maxCount,
    memoryRetrievalMaxTokens: limits.maxTokens,
    // HertzBeat integration is persisted in system_config (loaded after DB connect), not in startup env.
    hertzBeatMonitoringConfigured: false,
  };
}
