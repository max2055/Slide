import { afterEach, describe, expect, it, vi } from 'vitest';
import { selectSceneModel, resolveSceneModel, sceneForPurpose } from './scene-routing.js';
import { llmDatabaseService } from '../llm-database-service.js';
import { llmService } from '../llm-service.js';
import { createConfiguredAgentProvider } from '../adapter/llm-provider-factory.js';
import { dbConnection } from '../db-connection.js';

const provider = { id: 1, name: 'primary', display_name: 'Primary', enabled: true, is_default: true,
  default_model: 'base', models_supported: [{ id: 'fast' }, { id: 'reasoning' }], supports_function_call: true,
  supports_vision: false, context_window: 8192, deployment_type: 'api', api_format: 'openai-completions' } as any;
const binding = { scene: 'sql_analysis' as const, provider_id: 1, model: 'fast' };
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('scene routing', () => {
  it('checks selected model capabilities, including explicit tool rejection', () => {
    const models = [{ ...provider, supports_function_call: false, models_supported: [{ id: 'fast', contextWindow: 64000, supportsFunctionCall: true }, { id: 'reasoning', supportsFunctionCall: false }] }];
    expect(selectSceneModel(models, [binding], 'sql_analysis', { requiresFunctionCall: true, minContextWindow: 32000 }).provider.context_window).toBe(64000);
    expect(() => selectSceneModel([{ ...models[0], supports_function_call: true }], [{ ...binding, scene: 'chat', model: 'reasoning' }], 'chat')).toThrow('工具调用');
  });
  it('uses global default for unbound/unknown purposes and distinct models for one provider', () => {
    expect(selectSceneModel([provider], [], 'chat').model).toBe('base');
    expect(selectSceneModel([provider], [binding], 'other').model).toBe('base');
    expect(selectSceneModel([provider], [binding], 'sql_analysis').model).toBe('fast');
    expect(selectSceneModel([provider], [{ ...binding, model: 'reasoning' }], 'sql_analysis').model).toBe('reasoning');
  });
  it('scene binding takes priority over legacy explicit overrides', () => {
    expect(selectSceneModel([provider], [binding], 'sql_analysis', {}, { provider: 'other', model: 'other' }).model).toBe('fast');
  });
  it.each([
    ['deleted', []], ['disabled', [{ ...provider, enabled: false }]],
    ['missing model', [{ ...provider, models_supported: [] }]],
    ['tool capability', [{ ...provider, supports_function_call: false }]],
  ])('never falls back when a bound provider is %s', (_mode, providers) => {
    expect(() => selectSceneModel([...providers, { ...provider, id: 2 }], [binding], 'sql_analysis', { requiresFunctionCall: true })).toThrow('LLM 配置错误');
  });
  it('fails on unsupported vision/context and a disabled global default', () => {
    expect(() => selectSceneModel([provider], [], 'chat', { requiresVision: true })).toThrow('视觉');
    expect(() => selectSceneModel([provider], [], 'chat', { minContextWindow: 9000 })).toThrow('上下文');
    expect(() => selectSceneModel([{ ...provider, enabled: false }], [], 'chat')).toThrow('已禁用');
  });
  it('routes existing business purposes', () => {
    for (const purpose of ['sql_audit', 'sql_generation', 'topsql_analysis', 'sql_approval']) expect(sceneForPurpose(purpose)).toBe('sql_analysis');
    for (const purpose of ['fault_diagnosis', 'alert_rca', 'resource_diagnosis', 'log_analysis']) expect(sceneForPurpose(purpose)).toBe('fault_diagnosis');
    expect(sceneForPurpose('health_check')).toBe('health_check');
  });
  it('does not treat configuration read failure as no binding', async () => {
    await expect(resolveSceneModel({ getAllProviders: async () => [provider], getSceneBindings: async () => { throw new Error('offline'); } }, 'chat')).rejects.toThrow('offline');
  });
  it('shares resolution between tracked/streaming service and Agent and observes binding edits and removal', async () => {
    const boundProvider = { ...provider, is_default: false, api_base_url: 'https://scene.invalid/v1' };
    const defaultProvider = { ...provider, id: 2, name: 'global', default_model: 'global-model', api_base_url: 'https://default.invalid/v1' };
    vi.spyOn(llmDatabaseService, 'getAllProviders').mockResolvedValue([boundProvider, defaultProvider]);
    const bindings = vi.spyOn(llmDatabaseService, 'getSceneBindings').mockResolvedValue([binding]);
    vi.spyOn(llmDatabaseService, 'getProviderApiKey').mockResolvedValue('test-key');
    const request = vi.fn(async (_url: string, init?: RequestInit) => {
      const { model, stream } = JSON.parse(String(init?.body));
      if (stream) {
        return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return Response.json({ model, choices: [{ message: { content: 'ok' } }] });
    });
    vi.stubGlobal('fetch', request);

    const purpose = 'sql_analysis';
    const onChunk = vi.fn();
    expect(await llmService.chatWithTracking([], { purpose })).toMatchObject({ success: true, provider: 'primary', model: 'fast' });
    expect(await llmService.chatWithStreaming([], { purpose, onChunk })).toMatchObject({ success: true, provider: 'primary', model: 'fast' });
    expect(onChunk).toHaveBeenCalledWith('ok');
    expect((await createConfiguredAgentProvider(llmDatabaseService, purpose)).getDefaultModel()).toBe('fast');

    bindings.mockResolvedValue([{ ...binding, model: 'reasoning' }]);
    expect(await llmService.chatWithTracking([], { purpose })).toMatchObject({ success: true, provider: 'primary', model: 'reasoning' });
    expect((await createConfiguredAgentProvider(llmDatabaseService, purpose)).getDefaultModel()).toBe('reasoning');

    bindings.mockResolvedValue([]);
    expect(await llmService.chatWithTracking([], { purpose })).toMatchObject({ success: true, provider: 'global', model: 'global-model' });
    expect((await createConfiguredAgentProvider(llmDatabaseService, purpose)).getDefaultModel()).toBe('global-model');

    bindings.mockResolvedValue([{ ...binding, provider_id: 999 }]);
    expect(await llmService.chatWithTracking([], { purpose })).toMatchObject({ success: false, error: expect.stringContaining('已删除') });
    const invalid = await createConfiguredAgentProvider(llmDatabaseService, purpose);
    await expect(invalid.chat([], [])).rejects.toThrow('已删除');
    expect(request.mock.calls.map(([url, init]) => [url, JSON.parse(String(init?.body)).model])).toEqual([
      ['https://scene.invalid/v1/chat/completions', 'fast'],
      ['https://scene.invalid/v1/chat/completions', 'fast'],
      ['https://scene.invalid/v1/chat/completions', 'reasoning'],
      ['https://default.invalid/v1/chat/completions', 'global-model'],
    ]);
  });
  it('persists only references, supports clearing, and propagates read failures', async () => {
    const execute = vi.fn().mockResolvedValue([[binding]]);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as any);
    expect(await llmDatabaseService.getSceneBindings()).toEqual([binding]);
    await llmDatabaseService.saveSceneBinding('sql_analysis', binding);
    expect(execute).toHaveBeenLastCalledWith(expect.stringContaining('INSERT INTO llm_scene_bindings'), ['sql_analysis', 1, 'fast']);
    await llmDatabaseService.saveSceneBinding('sql_analysis', null);
    expect(execute).toHaveBeenLastCalledWith('DELETE FROM llm_scene_bindings WHERE scene = ?', ['sql_analysis']);
    execute.mockRejectedValue(new Error('db offline'));
    await expect(llmDatabaseService.getSceneBindings()).rejects.toThrow('LLM_CONFIGURATION_UNAVAILABLE');
  });
});
