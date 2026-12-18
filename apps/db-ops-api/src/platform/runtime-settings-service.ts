import { DEFAULT_RETRIEVAL_LIMITS } from '@slide/agent-core';
import { dbConnection } from '../db-connection.js';
import { DEFAULT_SESSION_RETENTION_DAYS, MAX_SESSION_RETENTION_DAYS } from '../session-retention.js';

export const RUNTIME_SETTINGS_CONFIG_KEY = 'runtime.settings';
const CACHE_TTL_MS = 5_000;
const CONFIG_DESCRIPTION = '运行时参数覆盖配置（记忆管线、Agent 运行与超时、会话清理）';

export const DEFAULT_SESSION_MAX_MESSAGES = 2000;
export const DEFAULT_AGENT_RUN_TIMEOUT_MS = 120_000;
export const DEFAULT_AGENT_MAX_ITERATIONS = 40;
export const DEFAULT_AGENT_LOOP_THRESHOLD = 5;
export const DEFAULT_LLM_TIMEOUT_S = 300;
export const DEFAULT_STREAM_IDLE_TIMEOUT_S = 60;

export const MAX_AGENT_CHAT_TIMEOUT_MS = 24 * 60 * 60 * 1000; // 24h
export const MAX_AGENT_RUN_TIMEOUT_MS = 30 * 60 * 1000; // 30m (matches agent-runtime-limits.ts)
export const MAX_STANDARD_AGENT_ITERATIONS = 200; // matches agent-runtime-limits.ts when agentLongChat=false
export const MAX_AGENT_ITERATIONS = 1000;
export const MAX_AGENT_LOOP_THRESHOLD = 1000;
export const MAX_LLM_TIMEOUT_S = 3600;
export const MAX_SESSION_MESSAGES = 100_000;
export const MIN_SESSION_MESSAGES = 10;
export const MAX_MEMORY_WORKSPACE_ID_LENGTH = 128;

export interface RuntimeSettingsOverrides {
  memoryPipelineEnabled?: boolean;
  memoryWorkspaceId?: string;
  memoryRetrievalMaxCount?: number;
  memoryRetrievalMaxTokens?: number;
  agentLongChat?: boolean;
  agentChatRunTimeoutMs?: number;
  agentRunTimeoutMs?: number;
  agentMaxIterations?: number;
  agentLoopThreshold?: number;
  llmTimeoutS?: number;
  streamIdleTimeoutS?: number;
  sessionRetentionDays?: number;
  sessionMaxMessages?: number;
}

export type RuntimeSettingKey = keyof RuntimeSettingsOverrides;
export type RuntimeSettingSource = 'db' | 'env' | 'default';

export interface EffectiveRuntimeSettings {
  memoryPipelineEnabled: boolean;
  memoryWorkspaceId: string;
  memoryRetrievalMaxCount: number;
  memoryRetrievalMaxTokens: number;
  agentLongChat: boolean;
  agentChatRunTimeoutMs: number | null;
  agentRunTimeoutMs: number | null;
  agentMaxIterations: number | null;
  agentLoopThreshold: number | null;
  llmTimeoutS: number | null;
  streamIdleTimeoutS: number | null;
  sessionRetentionDays: number;
  sessionMaxMessages: number;
}

export interface RuntimeSettingsSnapshot {
  overrides: RuntimeSettingsOverrides;
  effective: EffectiveRuntimeSettings;
  sources: Record<RuntimeSettingKey, RuntimeSettingSource>;
  hasStoredOverrides: boolean;
}

export const RUNTIME_SETTING_KEYS: readonly RuntimeSettingKey[] = [
  'memoryPipelineEnabled',
  'memoryWorkspaceId',
  'memoryRetrievalMaxCount',
  'memoryRetrievalMaxTokens',
  'agentLongChat',
  'agentChatRunTimeoutMs',
  'agentRunTimeoutMs',
  'agentMaxIterations',
  'agentLoopThreshold',
  'llmTimeoutS',
  'streamIdleTimeoutS',
  'sessionRetentionDays',
  'sessionMaxMessages',
] as const;

const ALLOWED_KEY_SET: ReadonlySet<string> = new Set(RUNTIME_SETTING_KEYS);

export interface RuntimeSettingsExecutor {
  execute(sql: string, values?: unknown[]): Promise<[unknown, unknown]>;
}

export class RuntimeSettingsError extends Error {
  constructor(
    public readonly code: string,
    public readonly status = 400,
    public readonly field?: RuntimeSettingKey,
  ) {
    super(code);
    this.name = 'RuntimeSettingsError';
  }
}

function parseEnvInt(raw: string | undefined, min: number, max: number): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return undefined;
  const num = Number(trimmed);
  return Number.isSafeInteger(num) && num >= min && num <= max ? num : undefined;
}

function parseEnvBool(raw: string | undefined): boolean | undefined {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return undefined;
}

function resolveEnvAndDefaults(env: NodeJS.ProcessEnv): {
  values: EffectiveRuntimeSettings;
  sources: Record<RuntimeSettingKey, 'env' | 'default'>;
} {
  const memEnabledEnv = parseEnvBool(env.SLIDE_MEMORY_PIPELINE_ENABLED);
  const memWsEnv = env.SLIDE_MEMORY_WORKSPACE_ID?.trim();
  const memCountEnv = parseEnvInt(env.SLIDE_MEMORY_RETRIEVAL_MAX_COUNT, 0, 20);
  const memTokensEnv = parseEnvInt(env.SLIDE_MEMORY_RETRIEVAL_MAX_TOKENS, 0, 32_768);

  const longChatEnv = parseEnvBool(env.AGENT_RUNTIME_LONG_CHAT);
  // Match runtime-policy.ts positive() lower bound (1ms) when reflecting legacy env values;
  // validateSingleField still enforces >= 5_000ms for new DB overrides.
  const chatTimeoutEnv = parseEnvInt(env.AGENT_CHAT_RUN_TIMEOUT_MS, 1, 2_147_483_647);
  const runTimeoutEnv = parseEnvInt(env.AGENT_RUN_TIMEOUT_MS, 1, 2_147_483_647);
  const maxIterEnv = parseEnvInt(env.AGENT_MAX_ITERATIONS, 1, MAX_AGENT_ITERATIONS);
  const loopEnv = parseEnvInt(env.AGENT_LOOP_THRESHOLD, 1, MAX_AGENT_LOOP_THRESHOLD);
  const llmTimeoutEnv = parseEnvInt(env.SLIDE_LLM_TIMEOUT_S, 1, MAX_LLM_TIMEOUT_S);
  const idleTimeoutEnv = parseEnvInt(env.SLIDE_STREAM_IDLE_TIMEOUT_S, 1, MAX_LLM_TIMEOUT_S);

  const retentionEnv = parseEnvInt(env.SESSION_RETENTION_DAYS, 1, MAX_SESSION_RETENTION_DAYS);
  const maxMsgsEnv = parseEnvInt(env.SESSION_MAX_MESSAGES, MIN_SESSION_MESSAGES, MAX_SESSION_MESSAGES);

  return {
    values: {
      memoryPipelineEnabled: memEnabledEnv ?? false,
      memoryWorkspaceId: memWsEnv ?? '',
      memoryRetrievalMaxCount: memCountEnv ?? DEFAULT_RETRIEVAL_LIMITS.maxCount,
      memoryRetrievalMaxTokens: memTokensEnv ?? DEFAULT_RETRIEVAL_LIMITS.maxTokens,
      agentLongChat: longChatEnv ?? false,
      agentChatRunTimeoutMs: chatTimeoutEnv ?? null,
      agentRunTimeoutMs: runTimeoutEnv ?? null,
      agentMaxIterations: maxIterEnv ?? null,
      agentLoopThreshold: loopEnv ?? null,
      llmTimeoutS: llmTimeoutEnv ?? null,
      streamIdleTimeoutS: idleTimeoutEnv ?? null,
      sessionRetentionDays: retentionEnv ?? DEFAULT_SESSION_RETENTION_DAYS,
      sessionMaxMessages: maxMsgsEnv ?? DEFAULT_SESSION_MAX_MESSAGES,
    },
    sources: {
      memoryPipelineEnabled: memEnabledEnv !== undefined ? 'env' : 'default',
      memoryWorkspaceId: memWsEnv ? 'env' : 'default',
      memoryRetrievalMaxCount: memCountEnv !== undefined ? 'env' : 'default',
      memoryRetrievalMaxTokens: memTokensEnv !== undefined ? 'env' : 'default',
      agentLongChat: longChatEnv !== undefined ? 'env' : 'default',
      agentChatRunTimeoutMs: chatTimeoutEnv !== undefined ? 'env' : 'default',
      agentRunTimeoutMs: runTimeoutEnv !== undefined ? 'env' : 'default',
      agentMaxIterations: maxIterEnv !== undefined ? 'env' : 'default',
      agentLoopThreshold: loopEnv !== undefined ? 'env' : 'default',
      llmTimeoutS: llmTimeoutEnv !== undefined ? 'env' : 'default',
      streamIdleTimeoutS: idleTimeoutEnv !== undefined ? 'env' : 'default',
      sessionRetentionDays: retentionEnv !== undefined ? 'env' : 'default',
      sessionMaxMessages: maxMsgsEnv !== undefined ? 'env' : 'default',
    },
  };
}

function validateIntField(key: RuntimeSettingKey, raw: unknown, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < min || raw > max) {
    throw new RuntimeSettingsError('RUNTIME_SETTINGS_INVALID', 400, key);
  }
  return raw;
}

function validateSingleField(key: RuntimeSettingKey, raw: unknown): RuntimeSettingsOverrides[RuntimeSettingKey] {
  switch (key) {
    case 'memoryPipelineEnabled':
    case 'agentLongChat':
      if (typeof raw !== 'boolean') throw new RuntimeSettingsError('RUNTIME_SETTINGS_INVALID', 400, key);
      return raw;
    case 'memoryWorkspaceId': {
      if (typeof raw !== 'string') throw new RuntimeSettingsError('RUNTIME_SETTINGS_INVALID', 400, key);
      const trimmed = raw.trim();
      if (trimmed.length > MAX_MEMORY_WORKSPACE_ID_LENGTH || /[\u0000-\u001f\u007f]/u.test(trimmed)) {
        throw new RuntimeSettingsError('RUNTIME_SETTINGS_INVALID', 400, key);
      }
      return trimmed;
    }
    case 'memoryRetrievalMaxCount':
      return validateIntField(key, raw, 0, 20);
    case 'memoryRetrievalMaxTokens':
      return validateIntField(key, raw, 0, 32_768);
    case 'agentChatRunTimeoutMs':
      return validateIntField(key, raw, 5_000, MAX_AGENT_CHAT_TIMEOUT_MS);
    case 'agentRunTimeoutMs':
      return validateIntField(key, raw, 5_000, MAX_AGENT_RUN_TIMEOUT_MS);
    case 'agentMaxIterations':
      return validateIntField(key, raw, 1, MAX_AGENT_ITERATIONS);
    case 'agentLoopThreshold':
      return validateIntField(key, raw, 1, MAX_AGENT_LOOP_THRESHOLD);
    case 'llmTimeoutS':
    case 'streamIdleTimeoutS':
      return validateIntField(key, raw, 1, MAX_LLM_TIMEOUT_S);
    case 'sessionRetentionDays':
      return validateIntField(key, raw, 1, MAX_SESSION_RETENTION_DAYS);
    case 'sessionMaxMessages':
      return validateIntField(key, raw, MIN_SESSION_MESSAGES, MAX_SESSION_MESSAGES);
  }
}

function parseStoredOverrides(raw: unknown): RuntimeSettingsOverrides {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    const result: RuntimeSettingsOverrides = {};
    for (const key of RUNTIME_SETTING_KEYS) {
      if (!Object.hasOwn(record, key) || record[key] === null || record[key] === undefined) continue;
      try {
        (result as Record<string, unknown>)[key] = validateSingleField(key, record[key]);
      } catch {
        // Ignore corrupted individual stored field so one bad DB row cannot lock out the runtime.
      }
    }
    return result;
  } catch {
    return {};
  }
}

function buildSnapshot(overrides: RuntimeSettingsOverrides, env: NodeJS.ProcessEnv): RuntimeSettingsSnapshot {
  const base = resolveEnvAndDefaults(env);
  const effective: EffectiveRuntimeSettings = { ...base.values };
  const sources: Record<RuntimeSettingKey, RuntimeSettingSource> = { ...base.sources };
  const cleanOverrides: RuntimeSettingsOverrides = {};
  for (const key of RUNTIME_SETTING_KEYS) {
    if (Object.hasOwn(overrides, key) && overrides[key] !== undefined) {
      (cleanOverrides as Record<string, unknown>)[key] = overrides[key];
      (effective as unknown as Record<string, unknown>)[key] = overrides[key];
      sources[key] = 'db';
    }
  }
  return {
    overrides: cleanOverrides,
    effective,
    sources,
    hasStoredOverrides: Object.keys(cleanOverrides).length > 0,
  };
}

/**
 * Overlay DB-sourced runtime settings onto a shallow copy of baseEnv so
 * resolveRuntimePolicy / loadAgentRuntimeLimits preserve exact existing semantics
 * when no DB override is present.
 */
export function applyDbAgentEnvOverrides(
  baseEnv: NodeJS.ProcessEnv,
  snapshot: RuntimeSettingsSnapshot,
): {
  env: NodeJS.ProcessEnv;
  overrides?: { llmTimeoutS?: number; streamIdleTimeoutS?: number; loopGuardThreshold?: number };
} {
  let env: NodeJS.ProcessEnv | null = null;
  const setEnv = (name: string, value: string) => {
    if (!env) env = { ...baseEnv };
    env[name] = value;
  };
  if (snapshot.sources.agentLongChat === 'db') {
    setEnv('AGENT_RUNTIME_LONG_CHAT', snapshot.effective.agentLongChat ? 'true' : 'false');
  }
  if (snapshot.sources.agentChatRunTimeoutMs === 'db' && snapshot.effective.agentChatRunTimeoutMs !== null) {
    setEnv('AGENT_CHAT_RUN_TIMEOUT_MS', String(snapshot.effective.agentChatRunTimeoutMs));
  }
  if (snapshot.sources.agentRunTimeoutMs === 'db' && snapshot.effective.agentRunTimeoutMs !== null) {
    setEnv('AGENT_RUN_TIMEOUT_MS', String(snapshot.effective.agentRunTimeoutMs));
  }
  if (snapshot.sources.agentMaxIterations === 'db' && snapshot.effective.agentMaxIterations !== null) {
    setEnv('AGENT_MAX_ITERATIONS', String(snapshot.effective.agentMaxIterations));
  }

  const overrides: { llmTimeoutS?: number; streamIdleTimeoutS?: number; loopGuardThreshold?: number } = {};
  if (snapshot.sources.llmTimeoutS === 'db' && snapshot.effective.llmTimeoutS !== null) {
    overrides.llmTimeoutS = snapshot.effective.llmTimeoutS;
  }
  if (snapshot.sources.streamIdleTimeoutS === 'db' && snapshot.effective.streamIdleTimeoutS !== null) {
    overrides.streamIdleTimeoutS = snapshot.effective.streamIdleTimeoutS;
  }
  if (snapshot.sources.agentLoopThreshold === 'db' && snapshot.effective.agentLoopThreshold !== null) {
    overrides.loopGuardThreshold = snapshot.effective.agentLoopThreshold;
  }

  return {
    env: env ?? baseEnv,
    ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
  };
}

export class RuntimeSettingsService {
  private cache: { overrides: RuntimeSettingsOverrides; expiresAt: number } | null = null;
  private cacheGeneration = 0;
  private mutationChain: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly executorProvider: () => RuntimeSettingsExecutor | null = () =>
      dbConnection.getPool() as RuntimeSettingsExecutor | null,
    private readonly envProvider: () => NodeJS.ProcessEnv = () => process.env,
    private readonly now: () => number = Date.now,
  ) {}

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private notifyListeners(): void {
    for (const listener of this.listeners) {
      try { listener(); } catch { /* Isolate listener errors. */ }
    }
  }

  invalidate(): void {
    this.cacheGeneration += 1;
    this.cache = null;
    this.notifyListeners();
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutationChain.then(fn, fn);
    this.mutationChain = run.then(() => undefined, () => undefined);
    return run;
  }

  private async loadStoredStrict(bypassCache = false): Promise<RuntimeSettingsOverrides> {
    if (!bypassCache && this.cache && this.cache.expiresAt > this.now()) {
      return this.cache.overrides;
    }
    const executor = this.executorProvider();
    if (!executor) throw new RuntimeSettingsError('RUNTIME_SETTINGS_UNAVAILABLE', 503);
    const gen = this.cacheGeneration;
    try {
      const [rows] = await executor.execute(
        'SELECT config_value FROM system_config WHERE config_key = ? LIMIT 1',
        [RUNTIME_SETTINGS_CONFIG_KEY],
      );
      const row = Array.isArray(rows) ? rows[0] as { config_value?: unknown } | undefined : undefined;
      const overrides = row ? parseStoredOverrides(row.config_value) : {};
      if (!bypassCache && gen === this.cacheGeneration) {
        this.cache = { overrides, expiresAt: this.now() + CACHE_TTL_MS };
      }
      return overrides;
    } catch {
      throw new RuntimeSettingsError('RUNTIME_SETTINGS_UNAVAILABLE', 503);
    }
  }

  async getSnapshot(): Promise<RuntimeSettingsSnapshot> {
    const overrides = await this.loadStoredStrict();
    return buildSnapshot(overrides, this.envProvider());
  }

  /**
   * Fail-open for runtime callers (chat, cron, cleanup): when the DB pool is absent
   * (isolated unit tests) or temporarily unreachable, return cached overrides or env/defaults.
   */
  async resolveSafe(): Promise<RuntimeSettingsSnapshot> {
    const env = this.envProvider();
    const executor = this.executorProvider();
    if (!executor) {
      return buildSnapshot({}, env);
    }
    try {
      const overrides = await this.loadStoredStrict();
      return buildSnapshot(overrides, env);
    } catch {
      return buildSnapshot(this.cache?.overrides ?? {}, env);
    }
  }

  /**
   * Replaces or merges runtime setting overrides. Explicit `null` clears a stored override
   * so that key falls back to its environment variable or code default.
   * Omitted keys keep their existing stored override.
   */
  async save(
    body: unknown,
    actorId: number,
  ): Promise<{ snapshot: RuntimeSettingsSnapshot; changedFields: RuntimeSettingKey[] }> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new RuntimeSettingsError('RUNTIME_SETTINGS_INVALID', 400);
    }
    const record = body as Record<string, unknown>;
    const unknownKeys = Object.keys(record).filter((k) => !ALLOWED_KEY_SET.has(k));
    if (unknownKeys.length > 0) {
      throw new RuntimeSettingsError('RUNTIME_SETTINGS_INVALID', 400);
    }
    // Validate incoming field types and bounds before querying DB or mutating cache.
    const parsedIncoming = new Map<RuntimeSettingKey, RuntimeSettingsOverrides[RuntimeSettingKey] | null>();
    for (const key of RUNTIME_SETTING_KEYS) {
      if (!Object.hasOwn(record, key) || record[key] === undefined) continue;
      const incoming = record[key];
      parsedIncoming.set(key, incoming === null ? null : validateSingleField(key, incoming));
    }

    return this.runSerialized(async () => {
      const executor = this.executorProvider();
      if (!executor) throw new RuntimeSettingsError('RUNTIME_SETTINGS_UNAVAILABLE', 503);

      const current = await this.loadStoredStrict(true);
      const next: RuntimeSettingsOverrides = { ...current };
      const changedFields: RuntimeSettingKey[] = [];

      for (const [key, value] of parsedIncoming) {
        if (value === null) {
          if (Object.hasOwn(next, key)) {
            delete (next as Record<string, unknown>)[key];
            changedFields.push(key);
          }
          continue;
        }
        if (next[key] !== value) {
          (next as Record<string, unknown>)[key] = value;
          changedFields.push(key);
        }
      }

      const env = this.envProvider();
      const candidate = buildSnapshot(next, env);
      if (candidate.effective.memoryPipelineEnabled && !candidate.effective.memoryWorkspaceId.trim()) {
        throw new RuntimeSettingsError('MEMORY_WORKSPACE_ID_REQUIRED', 400, 'memoryWorkspaceId');
      }
      if (
        candidate.sources.agentMaxIterations === 'db'
        && !candidate.effective.agentLongChat
        && candidate.effective.agentMaxIterations !== null
        && candidate.effective.agentMaxIterations > MAX_STANDARD_AGENT_ITERATIONS
      ) {
        throw new RuntimeSettingsError('AGENT_MAX_ITERATIONS_REQUIRES_LONG_CHAT', 400, 'agentMaxIterations');
      }

      if (changedFields.length === 0) {
        return { snapshot: candidate, changedFields };
      }

      try {
        if (Object.keys(next).length === 0) {
          await executor.execute('DELETE FROM system_config WHERE config_key = ?', [RUNTIME_SETTINGS_CONFIG_KEY]);
        } else {
          await executor.execute(
            `INSERT INTO system_config (config_key, config_value, value_type, description, updated_by)
             VALUES (?, ?, 'json', ?, ?)
             ON DUPLICATE KEY UPDATE
               config_value = VALUES(config_value),
               value_type = VALUES(value_type),
               description = VALUES(description),
               updated_by = VALUES(updated_by)`,
            [RUNTIME_SETTINGS_CONFIG_KEY, JSON.stringify(next), CONFIG_DESCRIPTION, actorId],
          );
        }
      } catch {
        throw new RuntimeSettingsError('RUNTIME_SETTINGS_UNAVAILABLE', 503);
      }

      this.cacheGeneration += 1;
      this.cache = { overrides: next, expiresAt: this.now() + CACHE_TTL_MS };
      this.notifyListeners();
      return { snapshot: candidate, changedFields };
    });
  }

  async resetAll(): Promise<{ snapshot: RuntimeSettingsSnapshot; changedFields: RuntimeSettingKey[] }> {
    return this.runSerialized(async () => {
      const executor = this.executorProvider();
      if (!executor) throw new RuntimeSettingsError('RUNTIME_SETTINGS_UNAVAILABLE', 503);
      const current = await this.loadStoredStrict(true);
      const changedFields = Object.keys(current) as RuntimeSettingKey[];
      if (changedFields.length === 0) {
        return { snapshot: buildSnapshot({}, this.envProvider()), changedFields };
      }
      try {
        await executor.execute('DELETE FROM system_config WHERE config_key = ?', [RUNTIME_SETTINGS_CONFIG_KEY]);
      } catch {
        throw new RuntimeSettingsError('RUNTIME_SETTINGS_UNAVAILABLE', 503);
      }
      this.cacheGeneration += 1;
      this.cache = { overrides: {}, expiresAt: this.now() + CACHE_TTL_MS };
      this.notifyListeners();
      return { snapshot: buildSnapshot({}, this.envProvider()), changedFields };
    });
  }
}

export const runtimeSettingsService = new RuntimeSettingsService();
