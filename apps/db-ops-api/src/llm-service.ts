import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { resolveSceneModel } from './llm/scene-routing.js';
import { createServiceProviderClient } from './llm/provider-connection.js';
import { llmDatabaseService, LLMProvider, ModelInfo } from './llm-database-service.js';

export interface ChatMessage { role: 'user' | 'assistant' | 'system'; content: string; }
export interface LLMUsage { input_tokens: number; output_tokens: number; total_tokens: number; }
export interface LLMResponse {
  success: boolean; content?: string; usage?: LLMUsage; model?: string; provider?: string; duration_ms?: number; error?: string;
}
export interface ChatOptions {
  provider?: string; model?: string; temperature?: number; maxTokens?: number; system?: string;
  requiresFunctionCall?: boolean; requiresVision?: boolean; minContextWindow?: number;
  userId?: number | null; sessionId?: string; instanceId?: number | null;
  purpose?: 'sql_analysis' | 'fault_diagnosis' | 'health_check' | 'chat' | string;
}
export interface ProviderClient { name: string; type: 'anthropic' | 'openai' | 'ollama' | 'azure'; client: Anthropic | OpenAI | null; config: LLMProvider; }

interface PublicProviderSummary {
  name: string; display_name: string; deployment_type: string; default_model: string | null;
  models_supported: ModelInfo[] | null; context_window: number;
  supports_function_call: boolean; supports_vision: boolean; enabled: boolean; is_default: boolean;
}

const projectProvider = (p: LLMProvider): PublicProviderSummary => ({
  name: p.name, display_name: p.display_name, deployment_type: p.deployment_type, default_model: p.default_model,
  models_supported: p.models_supported, context_window: p.context_window, supports_function_call: p.supports_function_call,
  supports_vision: p.supports_vision, enabled: p.enabled, is_default: p.is_default,
});
const withSystemMessage = (messages: ChatMessage[], system?: string): ChatMessage[] =>
  system && !messages.some(m => m.role === 'system') ? [{ role: 'system', content: system }, ...messages] : [...messages];
const buildAnthropicPayload = (messages: ChatMessage[], opts: { model: string; temperature: number; maxTokens?: number; system?: string }) => ({
  model: opts.model, max_tokens: opts.maxTokens || 2048, temperature: opts.temperature,
  system: opts.system || messages.find(m => m.role === 'system')?.content,
  messages: messages.filter(m => m.role !== 'system') as Anthropic.Messages.MessageParam[],
});
const makeUsage = (input_tokens: number, output_tokens: number): LLMUsage => ({ input_tokens, output_tokens, total_tokens: input_tokens + output_tokens });

export class LLMService {
  private providerClients = new Map<string, ProviderClient>();
  private providers = new Map<string, LLMProvider>();
  private defaultProviderName: string | null = null;
  private initialized = false;

  async initialize(): Promise<boolean> {
    const providers = new Map<string, LLMProvider>(), clients = new Map<string, ProviderClient>(), unavailable: string[] = [];
    let defaultName: string | null = null;
    try {
      const enabled = await llmDatabaseService.getEnabledProviders();
      for (const provider of enabled) {
        if (provider.is_default && !defaultName) defaultName = provider.name;
        try {
          const client = await this.createClient(provider);
          if (!client) { unavailable.push(provider.name); continue; }
          clients.set(provider.name, client); providers.set(provider.name, provider);
        } catch (err: any) { unavailable.push(provider.name); console.error('[LLM] Provider 不可用:', provider.name, err?.message); }
      }
      if (!clients.size) throw new Error('LLM_CREDENTIAL_NOT_CONFIGURED');
      this.providers = providers; this.providerClients = clients; this.defaultProviderName = defaultName; this.initialized = true;
      console.log(`[LLM] 已加载 ${enabled.length} 个提供商${unavailable.length ? `，不可用: ${unavailable.join(',')}` : ''}`);
      return true;
    } catch (err: any) { console.error('[LLM] 初始化失败:', err.message); return false; }
  }

  private async createClient(provider: LLMProvider): Promise<ProviderClient | null> {
    return createServiceProviderClient(provider, await llmDatabaseService.getProviderApiKey(provider.name, provider));
  }

  async reloadConfig(): Promise<void> { if (!(await this.initialize())) throw new Error('LLM_CONFIGURATION_UNAVAILABLE'); }

  async configureProvider(name: string): Promise<boolean> {
    this.providers.delete(name); this.providerClients.delete(name);
    if (this.defaultProviderName === name) this.defaultProviderName = null;
    try {
      const provider = await llmDatabaseService.getProviderByName(name);
      if (!provider || !provider.enabled) return false;
      const client = await this.createClient(provider);
      this.providers.set(name, provider);
      if (client) this.providerClients.set(name, client); else this.providerClients.delete(name);
      if (provider.is_default) this.defaultProviderName = name;
      return true;
    } catch (err) { console.error(`[LLM] 配置 ${name} 失败:`, err); return false; }
  }

  getAvailableProviders(): PublicProviderSummary[] { return Array.from(this.providers.values(), projectProvider); }

  private async resolveChatClient(options: ChatOptions): Promise<{ provider?: LLMProvider; client?: ProviderClient; selectedModel?: string; error?: string }> {
    try {
      const resolved = await resolveSceneModel(llmDatabaseService, options.purpose, options, options);
      const client = await this.createClient(resolved.provider);
      if (!client) throw new Error('LLM 客户端未初始化');
      return { provider: resolved.provider, client, selectedModel: resolved.model };
    } catch (err: any) { return { error: err.message }; }
  }

  private async recordUsageIfSession(provider: LLMProvider, options: ChatOptions, entry: { model: string; input_tokens: number; output_tokens: number; duration_ms: number; status: 'success' | 'error'; error_message: string | null }): Promise<void> {
    if (!options.sessionId) return;
    await llmDatabaseService.recordUsage({
      provider_id: provider.id, provider_name: provider.name, user_id: options.userId,
      session_id: options.sessionId, instance_id: options.instanceId, purpose: options.purpose || null, ...entry,
    });
  }

  async chatWithTracking(messages: ChatMessage[], options: ChatOptions): Promise<LLMResponse> {
    const start = Date.now(), resolved = await this.resolveChatClient(options);
    if (resolved.error || !resolved.provider || !resolved.client) return { success: false, error: resolved.error };
    const { provider, client, selectedModel } = resolved, merged = { ...options, model: selectedModel };
    try {
      const res = await this.callLLM(client, messages, { model: merged.model || provider.default_model, temperature: merged.temperature ?? provider.temperature ?? 0.7, maxTokens: merged.maxTokens ?? provider.max_tokens, system: merged.system });
      const duration_ms = Date.now() - start, inTok = res.usage?.input_tokens || 0, outTok = res.usage?.output_tokens || 0;
      await this.recordUsageIfSession(provider, merged, { model: res.model || provider.default_model || 'unknown', input_tokens: inTok, output_tokens: outTok, duration_ms, status: res.success ? 'success' : 'error', error_message: res.error || null });
      return { ...res, provider: provider.name, duration_ms, usage: makeUsage(inTok, outTok) };
    } catch (err: any) {
      const duration_ms = Date.now() - start;
      await this.recordUsageIfSession(provider, merged, { model: merged.model || provider.default_model || 'unknown', input_tokens: 0, output_tokens: 0, duration_ms, status: 'error', error_message: err.message });
      return { success: false, error: err.message, provider: provider.name, duration_ms };
    }
  }

  async chat(messages: ChatMessage[], provider?: string, model?: string, temperature = 0.7, maxTokens = 4096, system?: string, onChunk?: (chunk: string) => Promise<void> | void): Promise<LLMResponse> {
    const opts = { provider, model, temperature, maxTokens, system };
    return onChunk ? this.chatWithStreaming(messages, { ...opts, onChunk }) : this.chatWithTracking(messages, opts);
  }

  async chatWithStreaming(messages: ChatMessage[], options: ChatOptions & { onChunk: (chunk: string) => Promise<void> | void }): Promise<LLMResponse> {
    const start = Date.now(), resolved = await this.resolveChatClient(options);
    if (resolved.error || !resolved.provider || !resolved.client) return { success: false, error: resolved.error };
    const { provider, client, selectedModel } = resolved, model = selectedModel || provider.default_model;
    const common = { temperature: options.temperature ?? 0.7, maxTokens: options.maxTokens, system: options.system };
    try {
      let content = '';
      if (client.type === 'anthropic') {
        for await (const ev of await (client.client as Anthropic).messages.stream(buildAnthropicPayload(messages, { ...common, model: model || 'claude-sonnet-4-6' }))) {
          if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') { content += ev.delta.text; await options.onChunk(ev.delta.text); }
        }
      } else if (client.type === 'openai') {
        const stream = await (client.client as OpenAI).chat.completions.create({
          model: model || 'gpt-4o', messages: withSystemMessage(messages, common.system) as OpenAI.Chat.ChatCompletionMessageParam[],
          temperature: common.temperature, max_tokens: common.maxTokens, stream: true,
        });
        for await (const chunk of stream) { const d = chunk.choices[0]?.delta?.content; if (d) { content += d; await options.onChunk(d); } }
      } else return { success: false, error: `流式输出暂不支持 Provider: ${client.type}` };

      return {
        success: true, content, model: selectedModel, provider: provider.name, duration_ms: Date.now() - start,
        usage: makeUsage(Math.ceil(messages.reduce((a, m) => a + m.content.length / 4, 0)), Math.ceil(content.length / 4)),
      };
    } catch (err: any) { return { success: false, error: err.message, provider: provider.name }; }
  }

  private async callLLM(client: ProviderClient, messages: ChatMessage[], options: { model?: string | null; temperature?: number; maxTokens?: number; system?: string; timeoutMs?: number }): Promise<{ success: boolean; content?: string; usage?: LLMUsage; model?: string; error?: string }> {
    const model = options.model || client.config.default_model, temperature = options.temperature ?? 0.7;
    try {
      if (client.type === 'anthropic') {
        const res = await (client.client as Anthropic).messages.create(buildAnthropicPayload(messages, { model: model || 'claude-sonnet-4-6', temperature, maxTokens: options.maxTokens, system: options.system }));
        return { success: true, content: res.content[0].type === 'text' ? res.content[0].text : '', usage: makeUsage(res.usage.input_tokens, res.usage.output_tokens), model: res.model };
      }
      if (client.type === 'openai') {
        const res = await (client.client as OpenAI).chat.completions.create({
          model: model || 'gpt-4o', messages: withSystemMessage(messages, options.system) as OpenAI.Chat.ChatCompletionMessageParam[], temperature, max_tokens: options.maxTokens,
        });
        return { success: true, content: res.choices[0].message.content || '', usage: makeUsage(res.usage?.prompt_tokens || 0, res.usage?.completion_tokens || 0), model: res.model };
      }
      if (client.type === 'ollama') {
        const resp = await fetch(`${client.config.api_base_url || 'http://localhost:11434'}/api/chat`, {
          method: 'POST', redirect: 'error', ...(options.timeoutMs ? { signal: AbortSignal.timeout(options.timeoutMs) } : {}),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: model || 'qwen2.5-coder:32b', messages: withSystemMessage(messages, options.system), stream: false, options: { temperature, num_predict: options.maxTokens || 2048 } }),
        });
        if (!resp.ok) throw new Error(`Ollama API 错误：${resp.statusText}`);
        const res: any = await resp.json();
        return { success: true, content: res.message?.content || '', usage: makeUsage(res.prompt_eval_count || 0, res.eval_count || 0), model: res.model };
      }
      return { success: false, error: `不支持的 Provider 类型：${client.type}` };
    } catch (err: any) { return { success: false, error: err.message || `${client.name} 调用失败` }; }
  }

  async testConnection(provider?: string): Promise<LLMResponse> {
    const name = provider || this.defaultProviderName;
    if (!name) return { success: false, error: '没有配置默认的 LLM 提供商' };
    const cfg = this.providers.get(name);
    if (!cfg) return { success: false, error: `LLM 提供商 '${name}' 未配置` };
    const client = this.providerClients.get(name);
    if (!client) return { success: false, error: `LLM 提供商 '${name}' 客户端未初始化` };
    try {
      const res = await this.callLLM(client, [{ role: 'user', content: '请用一句话回复：你好' }], { model: cfg.default_model, temperature: 0.7, maxTokens: 20 });
      return res.success ? { success: true, content: `连接成功！模型：${res.model || 'unknown'}`, model: res.model, provider: name, usage: res.usage } : { success: false, error: res.error, provider: name };
    } catch (err: any) { return { success: false, error: `连接测试异常：${err.message}`, provider: name }; }
  }

  async testConnectionWithConfig(provider: string, apiKey: string, baseURL?: string, model?: string, overrides?: { apiFormat?: string; deploymentType?: string; providerConfig?: LLMProvider }): Promise<LLMResponse> {
    try {
      const info = overrides?.providerConfig || (await llmDatabaseService.getProviderByName(provider));
      if (!info) return { success: false, error: `LLM 提供商 '${provider}' 未配置`, provider };
      const client = createServiceProviderClient({
        ...info, api_format: overrides?.apiFormat || info.api_format,
        deployment_type: (overrides?.deploymentType as LLMProvider['deployment_type']) || info.deployment_type,
        api_base_url: baseURL || info.api_base_url, default_model: model || info.default_model,
      }, apiKey, true);
      const testModel = client.config.default_model;
      const res = await this.callLLM(client, [{ role: 'user', content: '请用一句话回复：你好' }], { model: testModel, temperature: 0.7, maxTokens: 50, timeoutMs: 15000 });
      return res.success ? { success: true, content: `连接成功！模型：${res.model || testModel}`, model: res.model, provider, usage: res.usage } : { success: false, error: 'LLM_TEST_CONNECTION_FAILED', provider };
    } catch { return { success: false, error: 'LLM_TEST_CONNECTION_FAILED', provider }; }
  }

  getConfig(): Record<string, PublicProviderSummary> {
    const out: Record<string, PublicProviderSummary> = {};
    this.providers.forEach((v, k) => { out[k] = projectProvider(v); });
    return out;
  }

  isInitialized(): boolean { return this.initialized; }
}

export const llmService = new LLMService();
