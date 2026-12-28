import type { LLMProvider, ModelInfo } from '../llm-database-service.js';
import { resolveModelReasoning, sanitizeModelReasoning } from './reasoning-config.js';
import { providerForModel } from './model-parameters.js';
import { getAllProviders } from './provider-catalog.js';

const modelTextFields = ['id', 'name', 'desc', 'parameterProvider'];
const modelBooleanFields = ['recommended', 'supportsFunctionCall', 'supportsVision'];
const modelLimitFields = ['contextWindow', 'maxTokens'];
const modelPriceFields = ['input', 'output'];
const browserModelFields = new Set([...modelTextFields, ...modelBooleanFields, ...modelLimitFields, 'parameterSource', 'cost', 'reasoning']);
const providerFields = [
  'id', 'name', 'display_name', 'deployment_type', 'api_format', 'default_model', 'context_window',
  'supports_function_call', 'supports_vision', 'input_cost_per_1k', 'output_cost_per_1k', 'enabled', 'is_default',
  'temperature', 'max_tokens', 'timeout_ms', 'rate_limit_per_minute', 'daily_quota', 'daily_quota_alert_threshold', 'created_at', 'updated_at',
] as const;

function publicBaseUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    const original = url.toString();
    url.username = ''; url.password = ''; url.hash = '';
    const versions = url.searchParams.getAll('api-version').filter(v => /^\d{4}-\d{2}-\d{2}(?:-preview)?$/.test(v));
    url.search = '';
    for (const v of versions) url.searchParams.append('api-version', v);
    return url.toString() === original ? value : url.toString();
  } catch { return null; }
}

function publicModel(model: Record<string, unknown>) {
  const metadata: Record<string, unknown> = {};
  for (const f of modelTextFields) if (typeof model[f] === 'string') metadata[f] = model[f];
  for (const f of modelBooleanFields) if (typeof model[f] === 'boolean') metadata[f] = model[f];
  for (const f of modelLimitFields) { const v = model[f]; if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) metadata[f] = v; }
  if (typeof model.parameterSource === 'string' && ['api', 'catalog', 'unknown', 'manual'].includes(model.parameterSource)) metadata.parameterSource = model.parameterSource;
  if (model.cost && typeof model.cost === 'object' && !Array.isArray(model.cost)) {
    const source = model.cost as Record<string, unknown>, cost: Record<string, number> = {};
    for (const f of modelPriceFields) { const v = source[f]; if (typeof v === 'number' && Number.isFinite(v) && v >= 0) cost[f] = v; }
    metadata.cost = cost;
  }
  const reasoning = sanitizeModelReasoning(model.reasoning);
  if (reasoning) metadata.reasoning = reasoning;
  return metadata;
}

export function retainStoredModelMetadata(models: ModelInfo[], stored: ModelInfo[] | null): ModelInfo[] {
  if (!Array.isArray(stored)) return models;
  const storedById = new Map(stored.filter(m => typeof m?.id === 'string').map(m => [m.id, m]));
  return models.map(model => {
    const previous = storedById.get(model.id) as (ModelInfo & { cost?: unknown }) | undefined;
    if (!previous) return model;
    const hidden = Object.fromEntries(Object.entries(previous).filter(([f]) => !browserModelFields.has(f)));
    const next = { ...hidden, ...model } as ModelInfo & { cost?: unknown };
    if (previous.cost && typeof previous.cost === 'object' && !Array.isArray(previous.cost)) {
      const oldPrices = Object.entries(previous.cost).filter(([f]) => !modelPriceFields.includes(f));
      if (oldPrices.length && (next.cost === undefined || next.cost && typeof next.cost === 'object' && !Array.isArray(next.cost))) {
        next.cost = Object.fromEntries([...oldPrices, ...Object.entries(next.cost ?? {})]);
      }
    }
    return next;
  });
}

export function publicLLMProvider(provider: LLMProvider) {
  return {
    ...Object.fromEntries(providerFields.map(f => [f, provider[f]])),
    hasApiKey: Boolean(provider.api_key_encrypted),
    api_base_url: publicBaseUrl(provider.api_base_url),
    models_supported: Array.isArray(provider.models_supported)
      ? provider.models_supported.filter((m): m is typeof m & Record<string, unknown> =>
        Boolean(m) && typeof m === 'object' && !Array.isArray(m) && typeof m.id === 'string' && m.id.trim().length > 0).map(publicModel)
      : null,
  };
}

function positiveSafeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function publicChatModels(providers: LLMProvider[]) {
  const catalogModels = getAllProviders().flatMap(p => p.models);
  return providers.flatMap(provider => {
    const providerContextWindow = positiveSafeInt(provider.context_window);
    const listed = Array.isArray(provider.models_supported) && provider.models_supported.length
      ? provider.models_supported.filter(m => Boolean(m) && typeof m.id === 'string' && m.id.trim().length > 0)
      : provider.default_model
        ? [{ id: provider.default_model, name: provider.default_model, contextWindow: providerContextWindow }]
        : [];
    const seen = new Set<string>();
    const toEntry = (m: { id: string; name?: unknown; contextWindow?: unknown; supportsVision?: unknown }) => {
      const reasoningConfig = resolveModelReasoning(provider, m.id);
      const hasReasoning = Boolean(reasoningConfig && reasoningConfig.protocol !== 'none');
      const effectiveProvider = providerForModel(provider, m.id);
      const catalog = catalogModels.find(c => c.id === m.id);
      const supportsVision = Boolean(effectiveProvider.supports_vision && (!catalog || catalog.input.includes('image')));
      return {
        id: m.id,
        name: (typeof m.name === 'string' && m.name.trim()) ? m.name : m.id,
        provider: provider.name,
        contextWindow: positiveSafeInt(m.contextWindow) ?? providerContextWindow,
        reasoning: hasReasoning,
        supportsVision,
        ...(hasReasoning && reasoningConfig ? { reasoningConfig } : {}),
      };
    };
    const entries = [];
    for (const m of listed) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      entries.push(toEntry(m));
    }
    if (provider.default_model && !seen.has(provider.default_model)) {
      entries.unshift(toEntry({ id: provider.default_model, name: provider.default_model, contextWindow: providerContextWindow }));
    }
    return entries;
  });
}
