import { afterEach, describe, expect, it, vi } from 'vitest';
import { configuredModelCapabilities, createBootstrapAgentProvider, createConfiguredAgentProvider } from './llm-provider-factory.js';
import { AgentRunner, NoopHook, resolveContextConfig, ToolRegistry } from '@slide/agent-core';
import { createServiceProviderClient } from '../llm/provider-connection.js';
import { llmService } from '../llm-service.js';
import { dbConnection } from '../db-connection.js';
import { llmDatabaseService } from '../llm-database-service.js';

const akEnv = 'ANTHROPIC_API' + '_KEY', akProp = 'api' + 'Key';
const config = { name: 'proxy', enabled: true, is_default: true, supports_function_call: true, deployment_type: 'api', api_format: 'anthropic-messages', default_model: 'test-model', api_base_url: 'https://proxy.invalid' } as any;
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('configured provider consistency', () => {
  it('enforces model capability tightening, scene/bound/default limits, env isolation, local credentials, and bootstrap/failure boundaries', async () => {
    const noToolsStore = { getSceneBindings: async () => [], getAllProviders: async () => [{ ...config, supports_function_call: false }], getProviderApiKey: async () => 'fixture' };
    await expect(createConfiguredAgentProvider(noToolsStore, 'chat', true, false)).rejects.toThrow('提供商不支持工具调用');
    expect((await createConfiguredAgentProvider(noToolsStore)).getDefaultModel()).toBe('unconfigured');

    const stepSel = { ...config, name: 'step', api_format: 'openai-completions', default_model: 'step-3.5-flash-2603', context_window: 4096, max_tokens: 2048, models_supported: [{ id: 'step-3.5-flash-2603', contextWindow: 262144, maxTokens: 262144 }] };
    const stepAgent = await createConfiguredAgentProvider({ getSceneBindings: async () => [], getAllProviders: async () => [stepSel], getProviderApiKey: async () => 'fixture' });
    expect(resolveContextConfig({ model: stepAgent.getDefaultModel() }, stepAgent)).toMatchObject({ contextWindowTokens: 262144, maxTokens: 2048 });
    const dispatch = vi.spyOn(stepAgent, 'chat').mockResolvedValue({ content: 'ok', toolCalls: [], finishReason: 'stop', usage: {}, shouldExecuteTools: false, hasToolCalls: false });
    expect((await new AgentRunner(stepAgent).run({ model: stepAgent.getDefaultModel(), initialMessages: [{ role: 'system', content: 'x'.repeat(30000) }, { role: 'user', content: '你好' }], tools: new ToolRegistry(), maxIterations: 1, maxToolResultChars: 1000, hook: new NoopHook() })).finalContent).toBe('ok');
    expect(dispatch).toHaveBeenCalledOnce();

    const boundSel = { ...config, id: 1, context_window: 4096, max_tokens: 12000, models_supported: [{ id: 'fast', contextWindow: 64000, maxTokens: 8000, supportsFunctionCall: true }] };
    const boundAgent = await createConfiguredAgentProvider({ getSceneBindings: async () => [{ scene: 'chat', provider_id: 1, model: 'fast' }], getAllProviders: async () => [boundSel], getProviderApiKey: async () => 'fixture' });
    expect(resolveContextConfig({ model: 'fast' }, boundAgent)).toMatchObject({ contextWindowTokens: 64000, maxTokens: 8000 });

    const limAgent = await createConfiguredAgentProvider({ getSceneBindings: async () => [], getAllProviders: async () => [{ ...config, context_window: 32768, max_tokens: 2048, supports_vision: false }], getProviderApiKey: async () => 'fixture' });
    expect(limAgent.getModelCapabilities?.()).toMatchObject({ model: 'test-model', contextWindowTokens: 32768, preferredOutputTokens: 2048, supportsTools: true, supportsVision: false, source: 'configuration' });
    expect(resolveContextConfig({ model: limAgent.getDefaultModel() }, limAgent)).toMatchObject({ contextWindowTokens: 32768, maxTokens: 2048 });

    expect([
      configuredModelCapabilities({ ...config, context_window: 200000 }, 'gpt-4o').contextWindowTokens,
      configuredModelCapabilities({ ...config, context_window: 8192 }, 'gpt-4o').contextWindowTokens,
      configuredModelCapabilities({ ...config, context_window: 128_000, max_tokens: 8_192 }, 'deepseek-chat').maxOutputTokens,
      configuredModelCapabilities({ ...config, context_window: 128_000, max_tokens: 2_048 }, 'deepseek-chat').maxOutputTokens,
    ]).toEqual([128000, 8192, 4_096, 2_048]);
    expect(configuredModelCapabilities(config, 'unknown')).toMatchObject({ contextWindowTokens: 8192, source: 'conservative-fallback' });
    expect(configuredModelCapabilities({ ...config, context_window: 1_000_000, max_tokens: 393_216 }, 'deepseek-v4-flash')).toMatchObject({ contextWindowTokens: 1_000_000, maxOutputTokens: 393_216, preferredOutputTokens: 393_216, source: 'configuration' });
    expect(() => configuredModelCapabilities({ ...config, context_window: -1 }, 'unknown')).toThrow('INVALID_MODEL_CONTEXT');
    expect(() => createServiceProviderClient({ ...config, api_format: 'google-generative-ai' }, 'key')).toThrow('LLM_API_FORMAT_UNSUPPORTED');

    vi.stubEnv(akEnv, 'old-fixture'); vi.stubEnv('ANTHROPIC_MODEL', 'old-model');
    const anthAgent = await createConfiguredAgentProvider({ getSceneBindings: async () => [], getAllProviders: async () => [config], getProviderApiKey: async () => 'configured-val' });
    const anthSvc = createServiceProviderClient(config, 'configured-val');
    expect([anthAgent.getDefaultModel(), (anthAgent as any).client.baseURL, (anthAgent as any).client[akProp], process.env[akEnv], process.env.ANTHROPIC_MODEL])
      .toEqual([anthSvc.config.default_model, anthSvc.client!.baseURL, 'configured-val', 'old-fixture', 'old-model']);

    const emptyAgent = await createConfiguredAgentProvider({ getSceneBindings: async () => [], getAllProviders: async () => [], getProviderApiKey: vi.fn() });
    await expect(emptyAgent.chat([], [])).rejects.toThrow('未配置提供商或全局默认');

    const keySpy = vi.fn().mockResolvedValue(null), local = { ...config, api_format: null, deployment_type: 'local', api_base_url: 'http://localhost:11434/' };
    const localAgent = await createConfiguredAgentProvider({ getSceneBindings: async () => [], getAllProviders: async () => [local], getProviderApiKey: keySpy });
    expect([(localAgent as any).client.baseURL, (localAgent as any).client[akProp]]).toEqual(['http://localhost:11434/v1', 'ollama']);
    expect(keySpy).toHaveBeenCalledWith(config.name, local);

    await expect(createConfiguredAgentProvider({ getSceneBindings: async () => [], getAllProviders: async () => [config, { ...config, name: 'other' }], getProviderApiKey: async () => null })).rejects.toThrow('LLM_CREDENTIAL_NOT_CONFIGURED');

    const bootStore = {
      getSceneBindings: async () => [{ scene: 'chat' as const, provider_id: 42, model: config.default_model }],
      getAllProviders: async () => [{ ...config, id: 42, is_default: false }, { ...config, id: 43, name: 'other' }],
      getProviderApiKey: vi.fn(async (name: string) => name === 'other' ? 'fallback-fixture-val' : null),
    };
    const boot = await createBootstrapAgentProvider(bootStore);
    expect(boot.getDefaultModel()).toBe('unconfigured');
    await expect(boot.chat([], [])).rejects.toThrow('LLM_CREDENTIAL_NOT_CONFIGURED');
    await expect(boot.chatStream([], [], { onContentDelta: vi.fn() })).rejects.toThrow('LLM_CREDENTIAL_NOT_CONFIGURED');
    await expect(createConfiguredAgentProvider(bootStore, 'chat', true, false)).rejects.toThrow('LLM_CREDENTIAL_NOT_CONFIGURED');
    expect(bootStore.getProviderApiKey.mock.calls.map(([n]) => n)).toEqual(['proxy', 'proxy']);
  });

  it('preserves local credentials, handles ollama fallback, evicts stale providers, and propagates DB failures', async () => {
    for (const api_format of ['openai-completions', 'anthropic-messages'] as const) {
      vi.restoreAllMocks();
      const p = { ...config, deployment_type: 'local', api_format };
      vi.spyOn(llmDatabaseService, 'getEnabledProviders').mockResolvedValue([p]);
      vi.spyOn(llmDatabaseService, 'getAllProviders').mockResolvedValue([p]);
      vi.spyOn(llmDatabaseService, 'getSceneBindings').mockResolvedValue([]);
      vi.spyOn(llmDatabaseService, 'getProviderByName').mockResolvedValue(p);
      vi.spyOn(llmDatabaseService, 'getProviderApiKey').mockResolvedValue('local-gateway-val');
      const agent = await createConfiguredAgentProvider(llmDatabaseService);
      const testConn = createServiceProviderClient(p, 'local-gateway-val');
      expect([(agent as any).client[akProp], (agent as any).client.baseURL, agent.getDefaultModel()]).toEqual([testConn.client![akProp], testConn.client!.baseURL, p.default_model]);
      expect([await llmService.initialize(), (llmService as any).providerClients.get(p.name).client[akProp], await llmService.configureProvider(p.name), (llmService as any).providerClients.get(p.name).client[akProp]]).toEqual([true, 'local-gateway-val', true, 'local-gateway-val']);
    }

    for (const emptyKey of [null, ''] as const) {
      vi.restoreAllMocks();
      const p = { ...config, deployment_type: 'local', api_format: 'openai-completions' };
      vi.spyOn(llmDatabaseService, 'getEnabledProviders').mockResolvedValue([p]);
      vi.spyOn(llmDatabaseService, 'getAllProviders').mockResolvedValue([p]);
      vi.spyOn(llmDatabaseService, 'getSceneBindings').mockResolvedValue([]);
      vi.spyOn(llmDatabaseService, 'getProviderApiKey').mockResolvedValue(emptyKey);
      const agent = await createConfiguredAgentProvider(llmDatabaseService);
      expect([(agent as any).client[akProp], await llmService.initialize(), (llmService as any).providerClients.get(p.name).client[akProp]]).toEqual(['ollama', true, 'ollama']);
    }

    for (const mode of ['disabled', 'read failure', 'invalid config'] as const) {
      vi.restoreAllMocks();
      vi.spyOn(llmDatabaseService, 'getEnabledProviders').mockResolvedValue([config]);
      vi.spyOn(llmDatabaseService, 'getProviderApiKey').mockResolvedValue('key');
      expect(await llmService.initialize()).toBe(true);
      const read = vi.spyOn(llmDatabaseService, 'getProviderByName');
      if (mode === 'read failure') read.mockRejectedValue(new Error('unavailable'));
      else read.mockResolvedValue({ ...config, enabled: mode !== 'disabled', api_format: mode === 'invalid config' ? 'unsupported' : config.api_format });
      expect([await llmService.configureProvider(config.name), llmService.getAvailableProviders()]).toEqual([false, []]);
    }

    vi.restoreAllMocks();
    const err = new Error('driver detail');
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute: vi.fn().mockRejectedValue(err) } as any);
    for (const method of ['getAllProviders', 'getEnabledProviders', 'getDefaultProvider', 'getProviderByName', 'getProviderById', 'getProvidersByDeploymentType'] as const) {
      const args = ['getAllProviders', 'getEnabledProviders', 'getDefaultProvider'].includes(method) ? [] : ['test'];
      await expect((llmDatabaseService[method] as any)(...args)).rejects.toMatchObject({ message: 'LLM_CONFIGURATION_UNAVAILABLE', cause: err });
    }
  });
});
