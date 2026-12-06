import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./llm/provider-connection.js', () => ({ createServiceProviderClient: vi.fn() }));
vi.mock('./llm/scene-routing.js', () => ({ resolveSceneModel: vi.fn() }));

const provider = (name: string, isDefault = false) => ({
  name, display_name: name, deployment_type: 'ollama', default_model: 'm', models_supported: null,
  context_window: 8192, supports_function_call: false, supports_vision: false, enabled: true, is_default: isDefault,
});

describe('LLMService provider isolation and reload', () => {
  beforeEach(() => vi.resetModules());

  it('isolates a Provider that cannot build a client instead of failing the whole service', async () => {
    const { createServiceProviderClient } = await import('./llm/provider-connection.js');
    (createServiceProviderClient as any).mockImplementation((p: any) => {
      if (p.name === 'bad') throw new Error('LLM_CREDENTIAL_NOT_CONFIGURED');
      return { name: p.name, type: 'ollama', client: null, config: p };
    });
    const { llmDatabaseService } = await import('./llm-database-service.js');
    vi.spyOn(llmDatabaseService, 'getEnabledProviders').mockResolvedValue([provider('good', true), provider('bad')] as any);
    vi.spyOn(llmDatabaseService, 'getProviderApiKey').mockResolvedValue('k');
    const { LLMService } = await import('./llm-service.js') as any;
    const service = new LLMService();
    await expect(service.initialize()).resolves.toBe(true);
    expect(service.getAvailableProviders().map((p: any) => p.name)).toEqual(['good']);
    expect(service.isInitialized()).toBe(true);
  });

  it('keeps the previous clients when a reload cannot load any provider', async () => {
    const { createServiceProviderClient } = await import('./llm/provider-connection.js');
    (createServiceProviderClient as any).mockImplementation((p: any) => ({ name: p.name, type: 'ollama', client: null, config: p }));
    const { llmDatabaseService } = await import('./llm-database-service.js');
    const enabled = vi.spyOn(llmDatabaseService, 'getEnabledProviders').mockResolvedValue([provider('good', true)] as any);
    vi.spyOn(llmDatabaseService, 'getProviderApiKey').mockResolvedValue('k');
    const { LLMService } = await import('./llm-service.js') as any;
    const service = new LLMService();
    expect(await service.initialize()).toBe(true);
    enabled.mockRejectedValueOnce(new Error('db down'));
    await expect(service.reloadConfig()).rejects.toThrow('LLM_CONFIGURATION_UNAVAILABLE');
    expect(service.isInitialized()).toBe(true);
    expect(service.getAvailableProviders().map((p: any) => p.name)).toEqual(['good']);
  });

  it.each([
    { purpose: 'log_analysis', rates: { input_cost_per_1k: undefined, output_cost_per_1k: undefined } },
    { purpose: 'risk_assessment', rates: { input_cost_per_1k: null, output_cost_per_1k: null } },
    { purpose: 'sql_generation', rates: { input_cost_per_1k: 0, output_cost_per_1k: 0 } },
    { purpose: 'chat', rates: { input_cost_per_1k: 0.03, output_cost_per_1k: 0.06 } },
  ])('records token usage without monetary conversion for general caller ($purpose) regardless of provider rates', async ({ purpose, rates }) => {
    const { createServiceProviderClient } = await import('./llm/provider-connection.js');
    const { resolveSceneModel } = await import('./llm/scene-routing.js');
    const { llmDatabaseService } = await import('./llm-database-service.js');

    const mockOpenAI = {
      chat: {
        completions: {
          create: vi.fn().mockResolvedValue({
            model: 'gpt-4o-mini',
            choices: [{ message: { content: 'ok' } }],
            usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
          }),
        },
      },
    };
    const configuredProvider = {
      id: 42,
      name: 'openai-no-rate',
      display_name: 'OpenAI No Rate',
      deployment_type: 'cloud_api',
      default_model: 'gpt-4o-mini',
      models_supported: null,
      context_window: 128000,
      supports_function_call: true,
      supports_vision: false,
      enabled: true,
      is_default: true,
      ...rates,
    };
    (resolveSceneModel as any).mockResolvedValue({ provider: configuredProvider, model: 'gpt-4o-mini' });
    (createServiceProviderClient as any).mockReturnValue({
      name: configuredProvider.name,
      type: 'openai',
      client: mockOpenAI,
      config: configuredProvider,
    });
    vi.spyOn(llmDatabaseService, 'getProviderApiKey').mockResolvedValue('synthetic-key');
    const recordUsage = vi.spyOn(llmDatabaseService, 'recordUsage').mockResolvedValue({ success: true });

    const { LLMService } = await import('./llm-service.js') as any;
    const service = new LLMService();
    const res = await service.chatWithTracking(
      [{ role: 'user', content: 'analyze log' }],
      { sessionId: `sess-${purpose}`, userId: 7, instanceId: 11, purpose },
    );

    expect(res.success).toBe(true);
    expect(res.usage).toEqual({ input_tokens: 120, output_tokens: 45, total_tokens: 165 });
    expect('cost_usd' in res.usage).toBe(false);
    expect(recordUsage).toHaveBeenCalledTimes(1);
    const recorded = recordUsage.mock.calls[0][0] as Record<string, unknown>;
    expect(recorded).toMatchObject({
      provider_id: 42,
      provider_name: 'openai-no-rate',
      model: 'gpt-4o-mini',
      user_id: 7,
      session_id: `sess-${purpose}`,
      instance_id: 11,
      input_tokens: 120,
      output_tokens: 45,
      status: 'success',
      purpose,
    });
    expect('cost_usd' in recorded).toBe(false);
  });
});
