/**
 * LLM 服务模块，按场景解析模型并追踪用量。
 */
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { resolveSceneModel } from './llm/scene-routing.js';
import { createServiceProviderClient } from './llm/provider-connection.js';
import { llmDatabaseService, LLMProvider, ModelInfo } from './llm-database-service.js';

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

export interface LLMUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
}

export interface LLMResponse {
  success: boolean;
  content?: string;
  usage?: LLMUsage;
  model?: string;
  provider?: string;
  duration_ms?: number;
  error?: string;
}

export interface ChatOptions {
  provider?: string;
  model?: string;
  temperature?: number;
  maxTokens?: number;
  system?: string;
  requiresFunctionCall?: boolean;
  requiresVision?: boolean;
  minContextWindow?: number;
  userId?: number | null;
  sessionId?: string;
  instanceId?: number | null;
  purpose?: 'sql_analysis' | 'fault_diagnosis' | 'health_check' | 'chat' | string;
}

export interface ProviderClient {
  name: string;
  type: 'anthropic' | 'openai' | 'ollama' | 'azure';
  client: Anthropic | OpenAI | null;
  config: LLMProvider;
}

interface PublicProviderSummary {
  name: string;
  display_name: string;
  deployment_type: string;
  default_model: string | null;
  models_supported: ModelInfo[] | null;
  context_window: number;
  supports_function_call: boolean;
  supports_vision: boolean;
  enabled: boolean;
  is_default: boolean;
}

function projectProvider(p: LLMProvider): PublicProviderSummary {
  return {
    name: p.name,
    display_name: p.display_name,
    deployment_type: p.deployment_type,
    default_model: p.default_model,
    models_supported: p.models_supported,
    context_window: p.context_window,
    supports_function_call: p.supports_function_call,
    supports_vision: p.supports_vision,
    enabled: p.enabled,
    is_default: p.is_default,
  };
}

function withSystemMessage(messages: ChatMessage[], system?: string): ChatMessage[] {
  return system && !messages.some(m => m.role === 'system')
    ? [{ role: 'system', content: system }, ...messages]
    : [...messages];
}

function buildAnthropicPayload(
  messages: ChatMessage[],
  options: { model: string; temperature: number; maxTokens?: number; system?: string },
) {
  return {
    model: options.model,
    max_tokens: options.maxTokens || 2048,
    temperature: options.temperature,
    system: options.system || messages.find(m => m.role === 'system')?.content,
    messages: messages.filter(m => m.role !== 'system') as Anthropic.Messages.MessageParam[],
  };
}

export class LLMService {
  private providerClients: Map<string, ProviderClient> = new Map();
  private providers: Map<string, LLMProvider> = new Map();
  private defaultProviderName: string | null = null;
  private initialized = false;

  async initialize(): Promise<boolean> {
    // Build into a temporary set and swap only on success so a failed reload preserves working clients.
    const providers = new Map<string, LLMProvider>();
    const clients = new Map<string, ProviderClient>();
    let defaultProviderName: string | null = null;
    const unavailable: string[] = [];
    try {
      const enabled = await llmDatabaseService.getEnabledProviders();
      for (const provider of enabled) {
        if (provider.is_default && !defaultProviderName) defaultProviderName = provider.name;
        try {
          const client = await this.createClient(provider);
          if (!client) { unavailable.push(provider.name); continue; }
          clients.set(provider.name, client);
          providers.set(provider.name, provider);
        } catch (error: any) {
          unavailable.push(provider.name);
          console.error('[LLM] Provider 不可用:', provider.name, error?.message);
        }
      }
      if (!clients.size) throw new Error('LLM_CREDENTIAL_NOT_CONFIGURED');
      this.providers = providers;
      this.providerClients = clients;
      this.defaultProviderName = defaultProviderName;
      this.initialized = true;
      console.log(`[LLM] 已加载 ${enabled.length} 个提供商${unavailable.length ? `，不可用: ${unavailable.join(',')}` : ''}`);
      return true;
    } catch (error: any) {
      console.error('[LLM] 初始化失败:', error.message);
      return false;
    }
  }

  private async createClient(provider: LLMProvider): Promise<ProviderClient | null> {
    const apiKey = await llmDatabaseService.getProviderApiKey(provider.name, provider);
    return createServiceProviderClient(provider, apiKey);
  }

  async reloadConfig(): Promise<void> {
    if (!await this.initialize()) throw new Error('LLM_CONFIGURATION_UNAVAILABLE');
  }

  async configureProvider(name: string): Promise<boolean> {
    this.providers.delete(name);
    this.providerClients.delete(name);
    if (this.defaultProviderName === name) this.defaultProviderName = null;
    try {
      const provider = await llmDatabaseService.getProviderByName(name);
      if (!provider || !provider.enabled) return false;
      const client = await this.createClient(provider);
      this.providers.set(name, provider);
      if (client) this.providerClients.set(name, client);
      else this.providerClients.delete(name);
      if (provider.is_default) this.defaultProviderName = name;
      return true;
    } catch (error) {
      console.error(`[LLM] 配置 ${name} 失败:`, error);
      return false;
    }
  }

  getAvailableProviders(): PublicProviderSummary[] {
    return Array.from(this.providers.values(), projectProvider);
  }

  private async resolveChatClient(options: ChatOptions): Promise<{
    provider?: LLMProvider;
    client?: ProviderClient;
    selectedModel?: string;
    error?: string;
  }> {
    try {
      const resolved = await resolveSceneModel(llmDatabaseService, options.purpose, options, options);
      const client = await this.createClient(resolved.provider);
      if (!client) throw new Error('LLM 客户端未初始化');
      return { provider: resolved.provider, client, selectedModel: resolved.model };
    } catch (error: any) {
      return { error: error.message };
    }
  }

  private async recordUsageIfSession(
    provider: LLMProvider,
    options: ChatOptions,
    entry: { model: string; input_tokens: number; output_tokens: number; duration_ms: number; status: 'success' | 'error'; error_message: string | null },
  ): Promise<void> {
    if (!options.sessionId) return;
    await llmDatabaseService.recordUsage({
      provider_id: provider.id,
      provider_name: provider.name,
      user_id: options.userId,
      session_id: options.sessionId,
      instance_id: options.instanceId,
      purpose: options.purpose || null,
      ...entry,
    });
  }

  async chatWithTracking(messages: ChatMessage[], options: ChatOptions): Promise<LLMResponse> {
    const startTime = Date.now();
    const resolved = await this.resolveChatClient(options);
    if (resolved.error || !resolved.provider || !resolved.client) {
      return { success: false, error: resolved.error };
    }
    const { provider, client, selectedModel } = resolved;
    const mergedOptions = { ...options, model: selectedModel };

    try {
      const result = await this.callLLM(client, messages, {
        model: mergedOptions.model || provider.default_model,
        temperature: mergedOptions.temperature ?? provider.temperature ?? 0.7,
        maxTokens: mergedOptions.maxTokens ?? provider.max_tokens,
        system: mergedOptions.system,
      });
      const duration_ms = Date.now() - startTime;
      const input_tokens = result.usage?.input_tokens || 0;
      const output_tokens = result.usage?.output_tokens || 0;
      await this.recordUsageIfSession(provider, mergedOptions, {
        model: result.model || provider.default_model || 'unknown',
        input_tokens,
        output_tokens,
        duration_ms,
        status: result.success ? 'success' : 'error',
        error_message: result.error || null,
      });
      return {
        ...result,
        provider: provider.name,
        duration_ms,
        usage: { input_tokens, output_tokens, total_tokens: input_tokens + output_tokens },
      };
    } catch (error: any) {
      const duration_ms = Date.now() - startTime;
      await this.recordUsageIfSession(provider, mergedOptions, {
        model: mergedOptions.model || provider.default_model || 'unknown',
        input_tokens: 0,
        output_tokens: 0,
        duration_ms,
        status: 'error',
        error_message: error.message,
      });
      return { success: false, error: error.message, provider: provider.name, duration_ms };
    }
  }

  async chat(
    messages: ChatMessage[],
    provider?: string,
    model?: string,
    temperature = 0.7,
    maxTokens = 4096,
    system?: string,
    onChunk?: (chunk: string) => Promise<void> | void,
  ): Promise<LLMResponse> {
    const opts = { provider, model, temperature, maxTokens, system };
    return onChunk
      ? this.chatWithStreaming(messages, { ...opts, onChunk })
      : this.chatWithTracking(messages, opts);
  }

  async chatWithStreaming(
    messages: ChatMessage[],
    options: ChatOptions & { onChunk: (chunk: string) => Promise<void> | void },
  ): Promise<LLMResponse> {
    const startTime = Date.now();
    const resolved = await this.resolveChatClient(options);
    if (resolved.error || !resolved.provider || !resolved.client) {
      return { success: false, error: resolved.error };
    }
    const { provider, client, selectedModel } = resolved;
    const model = selectedModel || provider.default_model;
    const common = { temperature: options.temperature ?? 0.7, maxTokens: options.maxTokens, system: options.system };

    try {
      let content: string;
      if (client.type === 'anthropic') {
        content = await this.callAnthropicStream(client.client as Anthropic, messages, { ...common, model: model || 'claude-sonnet-4-6' }, options.onChunk);
      } else if (client.type === 'openai') {
        content = await this.callOpenAIStream(client.client as OpenAI, messages, { ...common, model: model || 'gpt-4o' }, options.onChunk);
      } else {
        return { success: false, error: `流式输出暂不支持 Provider: ${client.type}` };
      }

      const input_tokens = Math.ceil(messages.reduce((acc, m) => acc + m.content.length / 4, 0));
      const output_tokens = Math.ceil(content.length / 4);
      return {
        success: true,
        content,
        model: selectedModel,
        provider: provider.name,
        duration_ms: Date.now() - startTime,
        usage: { input_tokens, output_tokens, total_tokens: input_tokens + output_tokens },
      };
    } catch (error: any) {
      return { success: false, error: error.message, provider: provider.name };
    }
  }

  private async callLLM(
    client: ProviderClient,
    messages: ChatMessage[],
    options: { model?: string | null; temperature?: number; maxTokens?: number; system?: string; timeoutMs?: number },
  ): Promise<{ success: boolean; content?: string; usage?: LLMUsage; model?: string; error?: string }> {
    const model = options.model || client.config.default_model;
    const temperature = options.temperature ?? 0.7;
    try {
      switch (client.type) {
        case 'anthropic':
          return await this.callAnthropic(client.client as Anthropic, messages, {
            model: model || 'claude-sonnet-4-6', temperature, maxTokens: options.maxTokens, system: options.system,
          });
        case 'openai':
          return await this.callOpenAI(client.client as OpenAI, messages, {
            model: model || 'gpt-4o', temperature, maxTokens: options.maxTokens, system: options.system,
          });
        case 'ollama':
          return await this.callOllama(client.config, messages, {
            model: model || 'qwen2.5-coder:32b', temperature, maxTokens: options.maxTokens, system: options.system, timeoutMs: options.timeoutMs,
          });
        default:
          return { success: false, error: `不支持的 Provider 类型：${client.type}` };
      }
    } catch (error: any) {
      return { success: false, error: error.message || `${client.name} 调用失败` };
    }
  }

  private async callAnthropicStream(
    client: Anthropic,
    messages: ChatMessage[],
    options: { model: string; temperature: number; maxTokens?: number; system?: string },
    onChunk: (chunk: string) => Promise<void> | void,
  ): Promise<string> {
    const stream = await client.messages.stream(buildAnthropicPayload(messages, options));
    let content = '';
    for await (const event of stream) {
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        content += event.delta.text;
        await onChunk(event.delta.text);
      }
    }
    return content;
  }

  private async callOpenAIStream(
    client: OpenAI,
    messages: ChatMessage[],
    options: { model: string; temperature: number; maxTokens?: number; system?: string },
    onChunk: (chunk: string) => Promise<void> | void,
  ): Promise<string> {
    const stream = await client.chat.completions.create({
      model: options.model,
      messages: withSystemMessage(messages, options.system) as OpenAI.Chat.ChatCompletionMessageParam[],
      temperature: options.temperature,
      max_tokens: options.maxTokens,
      stream: true,
    });
    let content = '';
    for await (const chunk of stream) {
      const delta = chunk.choices[0]?.delta?.content;
      if (delta) {
        content += delta;
        await onChunk(delta);
      }
    }
    return content;
  }

  private async callAnthropic(
    client: Anthropic,
    messages: ChatMessage[],
    options: { model: string; temperature: number; maxTokens?: number; system?: string },
  ): Promise<{ success: boolean; content?: string; usage: LLMUsage; model?: string; error?: string }> {
    const response = await client.messages.create(buildAnthropicPayload(messages, options));
    const { input_tokens, output_tokens } = response.usage;
    return {
      success: true,
      content: response.content[0].type === 'text' ? response.content[0].text : '',
      usage: { input_tokens, output_tokens, total_tokens: input_tokens + output_tokens },
      model: response.model,
    };
  }

  private async callOpenAI(
    client: OpenAI,
    messages: ChatMessage[],
    options: { model: string; temperature: number; maxTokens?: number; system?: string },
  ): Promise<{ success: boolean; content?: string; usage: LLMUsage; model?: string; error?: string }> {
    const response = await client.chat.completions.create({
      model: options.model,
      messages: withSystemMessage(messages, options.system) as OpenAI.Chat.ChatCompletionMessageParam[],
      temperature: options.temperature,
      max_tokens: options.maxTokens,
    });
    const input_tokens = response.usage?.prompt_tokens || 0;
    const output_tokens = response.usage?.completion_tokens || 0;
    return {
      success: true,
      content: response.choices[0].message.content || '',
      usage: { input_tokens, output_tokens, total_tokens: input_tokens + output_tokens },
      model: response.model,
    };
  }

  private async callOllama(
    provider: LLMProvider,
    messages: ChatMessage[],
    options: { model: string; temperature: number; maxTokens?: number; system?: string; timeoutMs?: number },
  ): Promise<{ success: boolean; content?: string; usage: LLMUsage; model?: string; error?: string }> {
    const baseUrl = provider.api_base_url || 'http://localhost:11434';
    const response = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      redirect: 'error',
      ...(options.timeoutMs ? { signal: AbortSignal.timeout(options.timeoutMs) } : {}),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: options.model,
        messages: withSystemMessage(messages, options.system),
        stream: false,
        options: { temperature: options.temperature, num_predict: options.maxTokens || 2048 },
      }),
    });
    if (!response.ok) throw new Error(`Ollama API 错误：${response.statusText}`);
    const result: any = await response.json();
    const input_tokens = result.prompt_eval_count || 0;
    const output_tokens = result.eval_count || 0;
    return {
      success: true,
      content: result.message?.content || '',
      usage: { input_tokens, output_tokens, total_tokens: input_tokens + output_tokens },
      model: result.model,
    };
  }

  async testConnection(provider?: string): Promise<LLMResponse> {
    const providerName = provider || this.defaultProviderName;
    if (!providerName) return { success: false, error: '没有配置默认的 LLM 提供商' };
    const providerConfig = this.providers.get(providerName);
    if (!providerConfig) return { success: false, error: `LLM 提供商 '${providerName}' 未配置` };
    const client = this.providerClients.get(providerName);
    if (!client) return { success: false, error: `LLM 提供商 '${providerName}' 客户端未初始化` };
    try {
      const result = await this.callLLM(client, [{ role: 'user', content: '请用一句话回复：你好' }], {
        model: providerConfig.default_model, temperature: 0.7, maxTokens: 20,
      });
      return result.success
        ? { success: true, content: `连接成功！模型：${result.model || 'unknown'}`, model: result.model, provider: providerName, usage: result.usage }
        : { success: false, error: result.error, provider: providerName };
    } catch (error: any) {
      return { success: false, error: `连接测试异常：${error.message}`, provider: providerName };
    }
  }

  async testConnectionWithConfig(
    provider: string,
    apiKey: string,
    baseURL?: string,
    model?: string,
    overrides?: { apiFormat?: string; deploymentType?: string; providerConfig?: LLMProvider },
  ): Promise<LLMResponse> {
    try {
      const providerInfo = overrides?.providerConfig || await llmDatabaseService.getProviderByName(provider);
      if (!providerInfo) return { success: false, error: `LLM 提供商 '${provider}' 未配置`, provider };
      const config: LLMProvider = {
        ...providerInfo,
        api_format: overrides?.apiFormat || providerInfo.api_format,
        deployment_type: (overrides?.deploymentType as LLMProvider['deployment_type']) || providerInfo.deployment_type,
        api_base_url: baseURL || providerInfo.api_base_url,
        default_model: model || providerInfo.default_model,
      };
      const client = createServiceProviderClient(config, apiKey, true);
      const testModel = client.config.default_model;
      const result = await this.callLLM(client, [{ role: 'user', content: '请用一句话回复：你好' }], {
        model: testModel, temperature: 0.7, maxTokens: 50, timeoutMs: 15000,
      });
      return result.success
        ? { success: true, content: `连接成功！模型：${result.model || testModel}`, model: result.model, provider, usage: result.usage }
        : { success: false, error: 'LLM_TEST_CONNECTION_FAILED', provider };
    } catch {
      return { success: false, error: 'LLM_TEST_CONNECTION_FAILED', provider };
    }
  }

  getConfig(): Record<string, PublicProviderSummary> {
    const config: Record<string, PublicProviderSummary> = {};
    this.providers.forEach((value, key) => { config[key] = projectProvider(value); });
    return config;
  }

  isInitialized(): boolean {
    return this.initialized;
  }
}

export const llmService = new LLMService();
