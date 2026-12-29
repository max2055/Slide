import mysql from 'mysql2/promise';
import type { ModelReasoningConfig } from '@slide/agent-core';
import { isSupportedApiFormat, API_FORMAT_MIGRATION_MESSAGE } from './llm/provider-api-format.js';
import type { LLMScene, SceneBinding } from './llm/scene-routing.js';
import { dbConnection, encryptData, decryptData, needsEncryptionMigration } from './db-connection';
import { CredentialDestinationError } from './llm/credential-destination-policy.js';
import { retainStoredModelMetadata } from './llm/public-provider.js';
import { sanitizeModelReasoning, validateModelReasoning } from './llm/reasoning-config.js';
import { buildUpdateSet, parseJsonColumn, withTransaction } from './db/query-helper.js';

export type DeploymentType = 'local' | 'cloud' | 'api';
export interface ModelInfo {
  id: string; name: string; recommended?: boolean; desc?: string; contextWindow?: number; maxTokens?: number;
  supportsFunctionCall?: boolean; supportsVision?: boolean; parameterProvider?: string;
  parameterSource?: 'api' | 'catalog' | 'unknown' | 'manual';
  reasoning?: ModelReasoningConfig;
}
export interface LLMProvider {
  id: number; name: string; display_name: string; deployment_type: DeploymentType;
  api_key_encrypted: string | null; api_format: string | null; api_base_url: string | null;
  default_model: string | null; models_supported: ModelInfo[] | null; context_window: number;
  supports_function_call: boolean; supports_vision: boolean; input_cost_per_1k: number; output_cost_per_1k: number;
  enabled: boolean; is_default: boolean; temperature: number; max_tokens: number; timeout_ms: number;
  rate_limit_per_minute: number; daily_quota: number | null; daily_quota_alert_threshold: number;
  created_at: Date; updated_at: Date;
}
export interface LLMProviderConfig {
  name: string; displayName?: string; deploymentType?: DeploymentType; apiKey?: string; apiFormat?: string;
  model?: string; baseURL?: string; modelsSupported?: ModelInfo[]; contextWindow?: number;
  supportsFunctionCall?: boolean; supportsVision?: boolean; inputCostPer1k?: number; outputCostPer1k?: number;
  enabled?: boolean; temperature?: number; maxTokens?: number; timeoutMs?: number;
  rateLimitPerMinute?: number; dailyQuota?: number | null; dailyQuotaAlertThreshold?: number;
}
export interface LLMUsageRecord {
  id: number; provider_id: number; provider_name: string; model: string; user_id: number | null;
  session_id: string; instance_id: number | null; input_tokens: number; output_tokens: number;
  total_tokens: number; cost_usd: number | null; duration_ms: number; status: 'success' | 'error';
  error_message: string | null; purpose: string | null; created_at: Date;
}

const PROVIDER_UPDATE_COLUMNS = [
  ['displayName', 'display_name'], ['deploymentType', 'deployment_type'], ['apiFormat', 'api_format', (v: string) => v || null],
  ['model', 'default_model'], ['baseURL', 'api_base_url'], ['contextWindow', 'context_window'],
  ['supportsFunctionCall', 'supports_function_call', (v: boolean) => (v ? 1 : 0)], ['supportsVision', 'supports_vision', (v: boolean) => (v ? 1 : 0)],
  ['inputCostPer1k', 'input_cost_per_1k'], ['outputCostPer1k', 'output_cost_per_1k'], ['temperature', 'temperature'],
  ['maxTokens', 'max_tokens'], ['timeoutMs', 'timeout_ms'], ['rateLimitPerMinute', 'rate_limit_per_minute'],
  ['dailyQuota', 'daily_quota'], ['dailyQuotaAlertThreshold', 'daily_quota_alert_threshold'],
] as const;

class LLMDatabaseService {
  private getPool(): mysql.Pool | null { return dbConnection.getPool(); }

  private async queryProviders(sql: string, values: any[] = [], connection?: Pick<mysql.Pool, 'execute'>, coerceEnabled = true): Promise<LLMProvider[]> {
    const pool = connection ?? this.getPool();
    if (!pool) throw new Error('LLM_CONFIGURATION_UNAVAILABLE');
    try {
      const [rows] = await pool.execute(sql, values) as any;
      return (Array.isArray(rows) ? rows : []).map((r: any) => ({
        ...r, ...(coerceEnabled ? { enabled: Boolean(r.enabled) } : {}),
        models_supported: parseJsonColumn<ModelInfo[] | null>(r.models_supported, null),
      }));
    } catch (error) { throw new Error('LLM_CONFIGURATION_UNAVAILABLE', { cause: error }); }
  }

  async getSceneBindings(connection?: Pick<mysql.Pool, 'execute'>): Promise<SceneBinding[]> {
    const pool = connection ?? this.getPool();
    if (!pool) throw new Error('LLM_CONFIGURATION_UNAVAILABLE');
    try { const [rows] = await pool.execute('SELECT scene, provider_id, model FROM llm_scene_bindings'); return rows as SceneBinding[]; }
    catch (error) { throw new Error('LLM_CONFIGURATION_UNAVAILABLE', { cause: error }); }
  }

  async saveSceneBinding(scene: LLMScene, binding: { provider_id: number; model: string } | null): Promise<void> {
    const pool = this.getPool();
    if (!pool) throw new Error('LLM_CONFIGURATION_UNAVAILABLE');
    if (!binding) await pool.execute('DELETE FROM llm_scene_bindings WHERE scene = ?', [scene]);
    else await pool.execute(`INSERT INTO llm_scene_bindings (scene, provider_id, model) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE provider_id = VALUES(provider_id), model = VALUES(model)`, [scene, binding.provider_id, binding.model]);
  }

  getAllProviders(connection?: Pick<mysql.Pool, 'execute'>): Promise<LLMProvider[]> {
    return this.queryProviders('SELECT * FROM llm_providers ORDER BY is_default DESC, deployment_type, name', [], connection);
  }
  getEnabledProviders(): Promise<LLMProvider[]> { return this.queryProviders('SELECT * FROM llm_providers WHERE enabled = TRUE ORDER BY is_default DESC, name'); }
  async getDefaultProvider(): Promise<LLMProvider | null> { return (await this.queryProviders('SELECT * FROM llm_providers WHERE is_default = TRUE AND enabled = TRUE LIMIT 1'))[0] ?? null; }
  async getProviderByName(name: string): Promise<LLMProvider | null> { return (await this.queryProviders('SELECT * FROM llm_providers WHERE name = ?', [name]))[0] ?? null; }
  async getProviderById(id: number): Promise<LLMProvider | null> { return (await this.queryProviders('SELECT * FROM llm_providers WHERE id = ?', [id]))[0] ?? null; }
  getProvidersByDeploymentType(type: DeploymentType): Promise<LLMProvider[]> { return this.queryProviders('SELECT * FROM llm_providers WHERE deployment_type = ? ORDER BY name', [type], undefined, false); }

  async getProviderApiKey(name: string, expectedConfig?: LLMProvider): Promise<string | null> {
    const provider = await this.getProviderByName(name);
    if (expectedConfig && (!provider || (['id', 'api_base_url', 'api_format', 'deployment_type', 'api_key_encrypted'] as const).some(f => provider[f] !== expectedConfig[f]))) {
      throw new CredentialDestinationError('LLM_TEST_CONFIGURATION_CHANGED：配置已变更，请重新测试', 409);
    }
    if (!provider?.api_key_encrypted) return null;
    try {
      const key = decryptData(provider.api_key_encrypted);
      if (needsEncryptionMigration(provider.api_key_encrypted)) {
        await this.getPool()?.execute('UPDATE llm_providers SET api_key_encrypted = ? WHERE id = ? AND api_key_encrypted = ?', [encryptData(key), provider.id, provider.api_key_encrypted]);
      }
      return key;
    } catch (err) { console.error('解密 API Key 失败:', err); return null; }
  }

  async configureProvider(config: LLMProviderConfig): Promise<{ success: boolean; error?: string; providerId?: number }> {
    if (config.displayName !== undefined && (typeof config.displayName !== 'string' || [...config.displayName].length > 100)) {
      return { success: false, error: 'LLM_DISPLAY_NAME_INVALID：显示名称最多 100 个字符' };
    }
    if (config.apiFormat !== undefined && config.apiFormat !== '' && !isSupportedApiFormat(config.apiFormat)) return { success: false, error: API_FORMAT_MIGRATION_MESSAGE };
    const invalid = () => ({ success: false, error: 'LLM_MODEL_PARAMETERS_INVALID：上下文和输出必须为正整数，且 Max Tokens + 1024 必须小于上下文窗口' });
    const pos = (n: unknown) => Number.isSafeInteger(n) && Number(n) > 0;
    if ((config.contextWindow !== undefined && (!pos(config.contextWindow) || config.contextWindow <= 1025))
      || (config.maxTokens !== undefined && !pos(config.maxTokens))
      || (config.contextWindow !== undefined && config.maxTokens !== undefined && config.maxTokens + 1024 >= config.contextWindow)
      || (config.modelsSupported !== undefined && (!Array.isArray(config.modelsSupported) || config.modelsSupported.some(m => !m || typeof m.id !== 'string' || !m.id.trim()
        || (m.contextWindow !== undefined && (!pos(m.contextWindow) || m.contextWindow <= 1025))
        || (m.maxTokens !== undefined && !pos(m.maxTokens))
        || (m.supportsFunctionCall !== undefined && typeof m.supportsFunctionCall !== 'boolean')
        || (m.supportsVision !== undefined && typeof m.supportsVision !== 'boolean')
        || !validateModelReasoning(m.reasoning))))) return invalid();

    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };
    try {
      const existing = await this.getProviderByName(config.name);
      const selected = (config.modelsSupported ?? existing?.models_supported)?.find(m => m.id === (config.model ?? existing?.default_model));
      const win = selected?.contextWindow ?? config.contextWindow ?? existing?.context_window ?? 4096;
      const derivedAutoMaxTokens = Math.min(4096, selected?.maxTokens ?? 4096, Math.max(1, win - 1025));
      if (config.maxTokens !== undefined && (config.maxTokens + 1024 >= win || (selected?.maxTokens !== undefined && config.maxTokens > selected.maxTokens))) {
        return invalid();
      }

      if (existing) {
        const existingMaxOutOfRange = !pos(existing.max_tokens)
          || existing.max_tokens + 1024 >= win
          || (selected?.maxTokens !== undefined && existing.max_tokens > selected.maxTokens);
        const effectiveConfig: LLMProviderConfig = config.maxTokens === undefined && existingMaxOutOfRange
          ? { ...config, maxTokens: derivedAutoMaxTokens }
          : config;
        const { sets: updates, values } = buildUpdateSet(effectiveConfig as unknown as Record<string, unknown>, PROVIDER_UPDATE_COLUMNS as any);
        if (config.apiKey !== undefined && config.apiKey.trim() !== '') { updates.push('api_key_encrypted = ?'); values.push(encryptData(config.apiKey)); }
        if (config.modelsSupported !== undefined) {
          const normalizedModels = config.modelsSupported.map(m => m.reasoning === undefined ? m : { ...m, reasoning: sanitizeModelReasoning(m.reasoning) });
          updates.push('models_supported = ?');
          values.push(JSON.stringify(retainStoredModelMetadata(normalizedModels, existing.models_supported)));
        }
        if (config.enabled !== undefined) { updates.push('enabled = ?'); values.push(config.enabled ? 1 : 0); if (!config.enabled) updates.push('is_default = FALSE'); }
        if (updates.length > 0) {
          values.push(config.name);
          let guard = '';
          if (config.modelsSupported !== undefined) {
            guard = " AND id = ? AND (CASE WHEN JSON_TYPE(models_supported) = 'NULL' THEN NULL ELSE models_supported END) <=> CAST(? AS JSON)";
            values.push(existing.id, existing.models_supported == null ? null : JSON.stringify(existing.models_supported));
          }
          const [updated] = await pool.execute<mysql.ResultSetHeader>(`UPDATE llm_providers SET ${updates.join(', ')} WHERE name = ?${guard}`, values);
          if (guard && updated.affectedRows === 0) return { success: false, error: 'LLM_MODEL_CONFIGURATION_CHANGED：模型配置已更新，请重新读取后保存' };
        }
        return { success: true, providerId: existing.id };
      }

      const [res] = await pool.execute<mysql.ResultSetHeader>(
        `INSERT INTO llm_providers (name, display_name, deployment_type, api_format, api_key_encrypted, api_base_url, default_model, models_supported, context_window, supports_function_call, supports_vision, input_cost_per_1k, output_cost_per_1k, enabled, temperature, max_tokens, timeout_ms, rate_limit_per_minute, daily_quota, daily_quota_alert_threshold)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          config.name, config.displayName ?? config.name.toUpperCase(), config.deploymentType || 'api', config.apiFormat || null,
          config.apiKey ? encryptData(config.apiKey) : null, config.baseURL || null, config.model || null,
          config.modelsSupported ? JSON.stringify(config.modelsSupported.map(m => m.reasoning === undefined ? m : { ...m, reasoning: sanitizeModelReasoning(m.reasoning) })) : null, config.contextWindow || 4096,
          config.supportsFunctionCall ? 1 : 0, config.supportsVision ? 1 : 0, config.inputCostPer1k || 0, config.outputCostPer1k || 0,
          config.enabled !== false ? 1 : 0, config.temperature ?? 0.7, config.maxTokens ?? derivedAutoMaxTokens, config.timeoutMs ?? 30000,
          config.rateLimitPerMinute ?? 60, config.dailyQuota ?? null, config.dailyQuotaAlertThreshold ?? 80,
        ],
      );
      return { success: true, providerId: res.insertId };
    } catch (err: any) { console.error('配置 LLM 提供商失败:', err); return { success: false, error: err.message }; }
  }

  async setDefaultProvider(name: string): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };
    try {
      await withTransaction(pool, async conn => {
        await conn.execute('SELECT id FROM llm_providers ORDER BY id FOR UPDATE');
        const [targets] = await conn.execute<mysql.RowDataPacket[]>('SELECT id, enabled FROM llm_providers WHERE name = ?', [name]);
        if (targets.length !== 1) throw new Error('提供商不存在');
        if (!targets[0].enabled) throw new Error('提供商未启用');
        await conn.execute('UPDATE llm_providers SET is_default = FALSE');
        const [res] = await conn.execute<mysql.ResultSetHeader>('UPDATE llm_providers SET is_default = TRUE WHERE id = ?', [targets[0].id]);
        if (res.affectedRows !== 1) throw new Error('提供商不存在');
      });
      return { success: true };
    } catch (err: any) { console.error('设置默认提供商失败:', err); return { success: false, error: err.message }; }
  }

  async toggleProvider(name: string, enabled: boolean): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };
    try { await pool.execute('UPDATE llm_providers SET enabled = ?, is_default = IF(?, is_default, FALSE) WHERE name = ?', [enabled ? 1 : 0, enabled ? 1 : 0, name]); return { success: true }; }
    catch (err: any) { console.error('切换提供商状态失败:', err); return { success: false, error: err.message }; }
  }

  async deleteProvider(name: string): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };
    try { await pool.execute('DELETE FROM llm_providers WHERE name = ?', [name]); return { success: true }; }
    catch (err: any) { console.error('删除提供商失败:', err); return { success: false, error: err.message }; }
  }

  async recordUsage(rec: {
    provider_id: number; provider_name: string; model: string; user_id?: number | null; session_id: string;
    instance_id?: number | null; input_tokens: number; output_tokens: number; duration_ms?: number;
    status?: 'success' | 'error'; error_message?: string | null; purpose?: string | null;
  }): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };
    try {
      await withTransaction(pool, async conn => {
        const totalTokens = rec.input_tokens + rec.output_tokens, duration = rec.duration_ms ?? 0, status = rec.status ?? 'success';
        const [clock] = await conn.execute<mysql.RowDataPacket[]>('SELECT CAST(CURRENT_TIMESTAMP AS CHAR) AS recorded_at, CAST(CURRENT_DATE AS CHAR) AS usage_date');
        const { recorded_at: recordedAt, usage_date: today } = clock[0];
        await conn.execute(`INSERT INTO llm_usage_daily_stats (provider_id, provider_name, model, date, total_cost_usd) VALUES (?, ?, ?, ?, NULL) ON DUPLICATE KEY UPDATE id = id`, [rec.provider_id, rec.provider_name, rec.model, today]);
        await conn.execute(
          `INSERT INTO llm_usage_records (provider_id, provider_name, model, user_id, session_id, instance_id, input_tokens, output_tokens, total_tokens, cost_usd, duration_ms, status, error_message, purpose, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
          [rec.provider_id, rec.provider_name, rec.model, rec.user_id ?? null, rec.session_id, rec.instance_id ?? null, rec.input_tokens, rec.output_tokens, totalTokens, duration, status, rec.error_message ?? null, rec.purpose ?? null, recordedAt],
        );
        const [counts] = await conn.execute<mysql.RowDataPacket[]>(
          `SELECT COUNT(DISTINCT user_id) AS unique_users, COUNT(DISTINCT session_id) AS unique_sessions FROM llm_usage_records WHERE provider_id = ? AND model = ? AND created_at >= ? AND created_at < DATE_ADD(?, INTERVAL 1 DAY)`,
          [rec.provider_id, rec.model, today, today],
        );
        await conn.execute(
          `UPDATE llm_usage_daily_stats SET avg_duration_ms = (avg_duration_ms * total_requests + ?) / (total_requests + 1), total_requests = total_requests + 1,
             total_input_tokens = total_input_tokens + ?, total_output_tokens = total_output_tokens + ?, total_tokens = total_tokens + ?,
             failed_requests = failed_requests + ?, unique_users = ?, unique_sessions = ?
           WHERE provider_id = ? AND model = ? AND date = ?`,
          [duration, rec.input_tokens, rec.output_tokens, totalTokens, status === 'error' ? 1 : 0, counts[0].unique_users, counts[0].unique_sessions, rec.provider_id, rec.model, today],
        );
      });
      return { success: true };
    } catch (err: any) { console.error('记录用量失败:', err); return { success: false, error: err.message }; }
  }
}

export const llmDatabaseService = new LLMDatabaseService();
