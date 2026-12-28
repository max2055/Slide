import { OpenAIProvider, UNKNOWN_CONTEXT_WINDOW, type ModelCapabilities, type LLMProvider as AgentProvider } from '@slide/agent-core';
import type { llmDatabaseService, LLMProvider } from '../llm-database-service.js';
import { resolveSceneModel, LLMConfigurationError } from '../llm/scene-routing.js';
import { resolveProviderConnection } from '../llm/provider-connection.js';
import { AnthropicProvider } from './llm-provider.js';
import { getAllProviders } from '../llm/provider-catalog.js';
import { setAnalysisProviderIdentity } from '../analysis/analysis-execution.js';
import { evidenceHash } from '../analysis/analysis-evidence.js';
import { providerForModel } from '../llm/model-parameters.js';
import { resolveModelReasoning } from '../llm/reasoning-config.js';

type ProviderStore = Pick<typeof llmDatabaseService, 'getAllProviders' | 'getSceneBindings' | 'getProviderApiKey'>;

function unavailableAgentProvider(error: Error): AgentProvider {
  const unavailable = async (): Promise<never> => { throw error; };
  return { getDefaultModel: () => 'unconfigured', chat: unavailable, chatStream: unavailable };
}

export async function createBootstrapAgentProvider(store: ProviderStore): Promise<AgentProvider> {
  try { return await createConfiguredAgentProvider(store); }
  catch (error) {
    if (!(error instanceof Error) || error.message !== 'LLM_CREDENTIAL_NOT_CONFIGURED') throw error;
    return unavailableAgentProvider(error);
  }
}

export function configuredModelCapabilities(provider: LLMProvider, model: string): ModelCapabilities {
  provider = providerForModel(provider, model);
  const selected = provider.models_supported?.find(m => m.id === model);
  const catalogs = getAllProviders();
  const catalog = catalogs.flatMap(p => p.models).find(m => m.id === model);
  const configured = provider.context_window;
  if (configured !== undefined && (!Number.isSafeInteger(configured) || configured <= 0)) throw new Error('INVALID_MODEL_CONTEXT');
  if ((provider.max_tokens !== undefined && (!Number.isSafeInteger(provider.max_tokens) || provider.max_tokens <= 0))
    || (selected?.maxTokens !== undefined && (!Number.isSafeInteger(selected.maxTokens) || selected.maxTokens <= 0))) throw new Error('INVALID_MODEL_OUTPUT');
  const nativeCatalog = catalogs.find(p => {
    try { const actual = new URL(provider.api_base_url ?? ''); return actual.protocol === 'https:' && actual.hostname === new URL(p.baseUrl).hostname; } catch { return false; }
  })?.models.find(m => m.id === model);
  const window = configured !== undefined ? Math.min(configured, catalog?.contextWindow ?? Infinity) : nativeCatalog?.contextWindow ?? UNKNOWN_CONTEXT_WINDOW;
  const storedMax = selected?.maxTokens ?? provider.max_tokens;
  const maxOutputTokens = storedMax !== undefined && catalog?.maxTokens !== undefined ? Math.min(storedMax, catalog.maxTokens) : storedMax ?? catalog?.maxTokens;
  const reasoning = resolveModelReasoning(provider, model);
  return {
    model, contextWindowTokens: window,
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(provider.max_tokens !== undefined ? { preferredOutputTokens: Math.min(provider.max_tokens, selected?.maxTokens ?? catalog?.maxTokens ?? Infinity, window - 1025) } : {}),
    supportsTools: !!provider.supports_function_call,
    supportsVision: !!provider.supports_vision && (!catalog || catalog.input.includes('image')),
    ...(reasoning ? { reasoning } : {}),
    source: configured !== undefined ? 'configuration' : nativeCatalog ? 'catalog' : 'conservative-fallback',
    version: 'slide-provider-config/catalog-v1',
  };
}

export async function createConfiguredAgentProvider(store: ProviderStore, purpose = 'chat', requiresFunctionCall = true, allowUnconfigured = true): Promise<AgentProvider> {
  let provider, model;
  try { ({ provider, model } = await resolveSceneModel(store, purpose, { requiresFunctionCall })); }
  catch (error) {
    if (!(error instanceof LLMConfigurationError) || !allowUnconfigured) throw error;
    return unavailableAgentProvider(error);
  }
  const apiKey = await store.getProviderApiKey(provider.name, provider);
  const connection = resolveProviderConnection({ ...provider, default_model: model }, apiKey);
  const capabilities = configuredModelCapabilities(provider, model);
  const identity = { provider: provider.name, providerId: provider.id, routeVersion: evidenceHash([provider.id, provider.updated_at, model, purpose, connection.format]) };
  const selected = connection.format === 'anthropic-messages'
    ? new AnthropicProvider({ ...connection, capabilities })
    : new OpenAIProvider({ ...connection, baseURL: connection.format === 'ollama' ? `${connection.baseURL!.replace(/\/+$/, '').replace(/\/v1$/, '')}/v1` : connection.baseURL, capabilities });
  setAnalysisProviderIdentity(selected, identity);
  return selected;
}
