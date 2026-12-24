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

type AgentOverrideKey = 'llmTimeoutS' | 'streamIdleTimeoutS' | 'loopGuardThreshold';

type SettingSpec =
  | { kind: 'bool'; envVar: string; defaultValue: boolean; dbEnvOverlay?: string }
  | { kind: 'string'; envVar: string; defaultValue: string; maxLength: number }
  | {
    kind: 'int';
    envVar: string;
    defaultValue: number | null;
    min: number;
    max: number;
    envMin?: number;
    envMax?: number;
    dbEnvOverlay?: string;
    dbOverrideKey?: AgentOverrideKey;
  };

const SETTING_SPECS: Record<RuntimeSettingKey, SettingSpec> = {
  memoryPipelineEnabled: { kind: 'bool', envVar: 'SLIDE_MEMORY_PIPELINE_ENABLED', defaultValue: false },
  memoryWorkspaceId: { kind: 'string', envVar: 'SLIDE_MEMORY_WORKSPACE_ID', defaultValue: '', maxLength: MAX_MEMORY_WORKSPACE_ID_LENGTH },
  memoryRetrievalMaxCount: { kind: 'int', envVar: 'SLIDE_MEMORY_RETRIEVAL_MAX_COUNT', defaultValue: DEFAULT_RETRIEVAL_LIMITS.maxCount, min: 0, max: 20 },
  memoryRetrievalMaxTokens: { kind: 'int', envVar: 'SLIDE_MEMORY_RETRIEVAL_MAX_TOKENS', defaultValue: DEFAULT_RETRIEVAL_LIMITS.maxTokens, min: 0, max: 32_768 },
  agentLongChat: { kind: 'bool', envVar: 'AGENT_RUNTIME_LONG_CHAT', defaultValue: false, dbEnvOverlay: 'AGENT_RUNTIME_LONG_CHAT' },
  // Match runtime-policy.ts positive() lower bound (1ms) when reflecting legacy env values; DB overrides enforce >= 5_000ms.
  agentChatRunTimeoutMs: { kind: 'int', envVar: 'AGENT_CHAT_RUN_TIMEOUT_MS', defaultValue: null, min: 5_000, max: MAX_AGENT_CHAT_TIMEOUT_MS, envMin: 1, envMax: 2_147_483_647, dbEnvOverlay: 'AGENT_CHAT_RUN_TIMEOUT_MS' },
  agentRunTimeoutMs: { kind: 'int', envVar: 'AGENT_RUN_TIMEOUT_MS', defaultValue: null, min: 5_000, max: MAX_AGENT_RUN_TIMEOUT_MS, envMin: 1, envMax: 2_147_483_647, dbEnvOverlay: 'AGENT_RUN_TIMEOUT_MS' },
  agentMaxIterations: { kind: 'int', envVar: 'AGENT_MAX_ITERATIONS', defaultValue: null, min: 1, max: MAX_AGENT_ITERATIONS, dbEnvOverlay: 'AGENT_MAX_ITERATIONS' },
  agentLoopThreshold: { kind: 'int', envVar: 'AGENT_LOOP_THRESHOLD', defaultValue: null, min: 1, max: MAX_AGENT_LOOP_THRESHOLD, dbOverrideKey: 'loopGuardThreshold' },
  llmTimeoutS: { kind: 'int', envVar: 'SLIDE_LLM_TIMEOUT_S', defaultValue: null, min: 1, max: MAX_LLM_TIMEOUT_S, dbOverrideKey: 'llmTimeoutS' },
  streamIdleTimeoutS: { kind: 'int', envVar: 'SLIDE_STREAM_IDLE_TIMEOUT_S', defaultValue: null, min: 1, max: MAX_LLM_TIMEOUT_S, dbOverrideKey: 'streamIdleTimeoutS' },
  sessionRetentionDays: { kind: 'int', envVar: 'SESSION_RETENTION_DAYS', defaultValue: DEFAULT_SESSION_RETENTION_DAYS, min: 1, max: MAX_SESSION_RETENTION_DAYS },
  sessionMaxMessages: { kind: 'int', envVar: 'SESSION_MAX_MESSAGES', defaultValue: DEFAULT_SESSION_MAX_MESSAGES, min: MIN_SESSION_MESSAGES, max: MAX_SESSION_MESSAGES },
};

export const RUNTIME_SETTING_KEYS: readonly RuntimeSettingKey[] = Object.keys(SETTING_SPECS) as RuntimeSettingKey[];
const ALLOWED_KEY_SET: ReadonlySet<string> = new Set(RUNTIME_SETTING_KEYS);

function parseEnvInt(raw: string | undefined, min: number, max: number): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return undefined;
  const num = Number(trimmed);
  return Number.isSafeInteger(num) && num >= min && num <= max ? num : undefined;
}

function resolveEnvValue(spec: SettingSpec, raw: string | undefined): { value: unknown; fromEnv: boolean } {
  if (spec.kind === 'bool') {
    const parsed = raw === 'true' ? true : raw === 'false' ? false : undefined;
    return { value: parsed ?? spec.defaultValue, fromEnv: parsed !== undefined };
  }
  if (spec.kind === 'string') {
    const trimmed = raw?.trim();
    return { value: trimmed ?? spec.defaultValue, fromEnv: Boolean(trimmed) };
  }
  const parsed = parseEnvInt(raw, spec.envMin ?? spec.min, spec.envMax ?? spec.max);
  return { value: parsed ?? spec.defaultValue, fromEnv: parsed !== undefined };
}

function validateSingleField(key: RuntimeSettingKey, raw: unknown): RuntimeSettingsOverrides[RuntimeSettingKey] {
  const spec = SETTING_SPECS[key];
  if (spec.kind === 'bool') {
    if (typeof raw !== 'boolean') throw new RuntimeSettingsError('RUNTIME_SETTINGS_INVALID', 400, key);
    return raw;
  }
  if (spec.kind === 'string') {
    if (typeof raw !== 'string') throw new RuntimeSettingsError('RUNTIME_SETTINGS_INVALID', 400, key);
    const trimmed = raw.trim();
    if (trimmed.length > spec.maxLength || /[\u0000-\u001f\u007f]/u.test(trimmed)) {
      throw new RuntimeSettingsError('RUNTIME_SETTINGS_INVALID', 400, key);
    }
    return trimmed;
  }
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < spec.min || raw > spec.max) {
    throw new RuntimeSettingsError('RUNTIME_SETTINGS_INVALID', 400, key);
  }
  return raw;
}

function parseStoredOverrides(raw: unknown): RuntimeSettingsOverrides {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    const result: RuntimeSettingsOverrides = {};
    for (const key of RUNTIME_SETTING_KEYS) {
      if (!Object.hasOwn(record, key) || record[key] == null) continue;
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
  const effective = {} as Record<string, unknown>;
  const sources = {} as Record<RuntimeSettingKey, RuntimeSettingSource>;
  const cleanOverrides: RuntimeSettingsOverrides = {};
  for (const key of RUNTIME_SETTING_KEYS) {
    const spec = SETTING_SPECS[key];
    if (Object.hasOwn(overrides, key) && overrides[key] !== undefined) {
      (cleanOverrides as Record<string, unknown>)[key] = overrides[key];
      effective[key] = overrides[key];
      sources[key] = 'db';
    } else {
      const resolved = resolveEnvValue(spec, env[spec.envVar]);
      effective[key] = resolved.value;
      sources[key] = resolved.fromEnv ? 'env' : 'default';
    }
  }
  return {
    overrides: cleanOverrides,
    effective: effective as unknown as EffectiveRuntimeSettings,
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
  const overrides: Partial<Record<AgentOverrideKey, number>> = {};
  for (const key of RUNTIME_SETTING_KEYS) {
    if (snapshot.sources[key] !== 'db') continue;
    const spec = SETTING_SPECS[key];
    const value = snapshot.effective[key];
    if (value === null) continue;
    if ('dbEnvOverlay' in spec && spec.dbEnvOverlay) {
      if (!env) env = { ...baseEnv };
      env[spec.dbEnvOverlay] = String(value);
    }
    if (spec.kind === 'int' && spec.dbOverrideKey && typeof value === 'number') {
      overrides[spec.dbOverrideKey] = value;
    }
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
    return buildSnapshot(await this.loadStoredStrict(), this.envProvider());
  }

  /**
   * Fail-open for runtime callers (chat, cron, cleanup): when the DB pool is absent
   * (isolated unit tests) or temporarily unreachable, return cached overrides or env/defaults.
   */
  async resolveSafe(): Promise<RuntimeSettingsSnapshot> {
    const env = this.envProvider();
    if (!this.executorProvider()) return buildSnapshot({}, env);
    try {
      return buildSnapshot(await this.loadStoredStrict(), env);
    } catch {
      return buildSnapshot(this.cache?.overrides ?? {}, env);
    }
  }

  private async commitOverrides(
    executor: RuntimeSettingsExecutor,
    next: RuntimeSettingsOverrides,
    actorId?: number,
  ): Promise<void> {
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
          [RUNTIME_SETTINGS_CONFIG_KEY, JSON.stringify(next), CONFIG_DESCRIPTION, actorId ?? null],
        );
      }
    } catch {
      throw new RuntimeSettingsError('RUNTIME_SETTINGS_UNAVAILABLE', 503);
    }
    this.cacheGeneration += 1;
    this.cache = { overrides: next, expiresAt: this.now() + CACHE_TTL_MS };
    this.notifyListeners();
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
    if (Object.keys(record).some((k) => !ALLOWED_KEY_SET.has(k))) {
      throw new RuntimeSettingsError('RUNTIME_SETTINGS_INVALID', 400);
    }
    const parsedIncoming = new Map<RuntimeSettingKey, RuntimeSettingsOverrides[RuntimeSettingKey] | null>();
    for (const key of RUNTIME_SETTING_KEYS) {
      if (!Object.hasOwn(record, key) || record[key] === undefined) continue;
      parsedIncoming.set(key, record[key] === null ? null : validateSingleField(key, record[key]));
    }

    return this.runSerialized(async () => {
      const executor = this.executorProvider();
      if (!executor) throw new RuntimeSettingsError('RUNTIME_SETTINGS_UNAVAILABLE', 503);

      const next: RuntimeSettingsOverrides = { ...(await this.loadStoredStrict(true)) };
      const changedFields: RuntimeSettingKey[] = [];
      for (const [key, value] of parsedIncoming) {
        if (value === null) {
          if (Object.hasOwn(next, key)) {
            delete (next as Record<string, unknown>)[key];
            changedFields.push(key);
          }
        } else if (next[key] !== value) {
          (next as Record<string, unknown>)[key] = value;
          changedFields.push(key);
        }
      }

      const candidate = buildSnapshot(next, this.envProvider());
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
      if (changedFields.length > 0) await this.commitOverrides(executor, next, actorId);
      return { snapshot: candidate, changedFields };
    });
  }

  async resetAll(): Promise<{ snapshot: RuntimeSettingsSnapshot; changedFields: RuntimeSettingKey[] }> {
    return this.runSerialized(async () => {
      const executor = this.executorProvider();
      if (!executor) throw new RuntimeSettingsError('RUNTIME_SETTINGS_UNAVAILABLE', 503);
      const changedFields = Object.keys(await this.loadStoredStrict(true)) as RuntimeSettingKey[];
      if (changedFields.length > 0) await this.commitOverrides(executor, {});
      return { snapshot: buildSnapshot({}, this.envProvider()), changedFields };
    });
  }
}

export const runtimeSettingsService = new RuntimeSettingsService();
