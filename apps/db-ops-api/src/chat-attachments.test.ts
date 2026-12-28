import { describe, expect, it } from 'vitest';
import { ChatAttachmentStore, detectImageMimeFromMagicBytes } from './chat-attachments.js';
import { createAgentProviderForModel } from './adapter/llm-provider-factory.js';
import { deriveSessionTitle } from './adapter/direct-adapter.js';
import type { LLMProvider } from './llm-database-service.js';

// Minimal valid 1x1 PNG bytes
const PNG_1X1_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';

describe('ChatAttachmentStore, session model routing, and auto session title', () => {
  it('validates magic bytes, rejects spoofed MIME types, and isolates attachments per actor', () => {
    const store = new ChatAttachmentStore({ ttlMs: 60_000 });
    expect(detectImageMimeFromMagicBytes(Buffer.from(PNG_1X1_B64, 'base64'))).toBe('image/png');
    expect(detectImageMimeFromMagicBytes(Buffer.from('not an image at all'))).toBeNull();

    // Rejects spoofed MIME (PNG bytes claimed as image/jpeg)
    expect(() => store.saveBase64Image({
      actorId: 1, mimeType: 'image/jpeg', dataBase64: PNG_1X1_B64,
    })).toThrow(/文件头校验失败/);

    // Rejects unsupported MIME
    expect(() => store.saveBase64Image({
      actorId: 1, mimeType: 'image/svg+xml', dataBase64: Buffer.from('<svg></svg>').toString('base64'),
    })).toThrow(/仅支持/);

    // Saves valid PNG and enforces actor ownership on resolve
    const saved = store.saveBase64Image({
      actorId: 7, mimeType: 'image/png', dataBase64: PNG_1X1_B64, filename: '../evil/shot.png', now: 1000,
    });
    expect(saved.attachmentId).toMatch(/^att_/);
    expect(saved.filename).toBe('..evilshot.png');
    expect(saved.tokens).toBe(1600);

    const resolved = store.resolveForActor(7, [{ attachmentId: saved.attachmentId }], 1500);
    expect(resolved).toHaveLength(1);
    expect(resolved[0].source.reference).toMatch(/^data:image\/png;base64,/);

    // Cross-actor and expired lookups fail closed
    expect(() => store.resolveForActor(8, [{ attachmentId: saved.attachmentId }], 1500)).toThrow(/已过期或不存在/);
    expect(() => store.resolveForActor(7, [{ attachmentId: saved.attachmentId }], 70_000)).toThrow(/已过期或不存在/);

    // Invalid/malformed attachmentId fails closed instead of being silently skipped
    expect(() => store.resolveForActor(7, [{ attachmentId: '' }], 1500)).toThrow(/格式无效/);
    expect(() => store.resolveForActor(7, [{ attachmentId: 'bad-id' }], 1500)).toThrow(/格式无效/);

    // Per-actor byte cap evicts only the flooding actor's entries without evicting other actors
    const boundedStore = new ChatAttachmentStore({ maxTotalBytes: 2000, maxBytesPerActor: 300, maxPerActor: 32 });
    const victim = boundedStore.saveBase64Image({ actorId: 1, mimeType: 'image/png', dataBase64: PNG_1X1_B64, now: 1000 });
    for (let i = 0; i < 6; i++) {
      boundedStore.saveBase64Image({ actorId: 2, mimeType: 'image/png', dataBase64: PNG_1X1_B64, now: 1000 + i });
    }
    expect(boundedStore.resolveForActor(1, [{ attachmentId: victim.attachmentId }], 1100)).toHaveLength(1);
  });

  it('resolves explicit session-selected model across enabled providers and rejects disabled/non-tool models', async () => {
    const providers: LLMProvider[] = [
      {
        id: 1, name: 'deepseek', display_name: 'DeepSeek', deployment_type: 'cloud', api_format: 'openai-completions',
        api_base_url: 'https://api.deepseek.com/v1', default_model: 'deepseek-flash',
        models_supported: [
          { id: 'deepseek-flash', name: 'DeepSeek Flash', contextWindow: 1_048_576, maxTokens: 65_536 },
          { id: 'deepseek-v4-pro', name: 'DeepSeek Pro', contextWindow: 1_048_576, maxTokens: 65_536 },
        ],
        context_window: 1_048_576, supports_function_call: true, supports_vision: true,
        input_cost_per_1k: 0, output_cost_per_1k: 0, enabled: true, is_default: true,
        temperature: 0.3, max_tokens: 4096, timeout_ms: 30_000, rate_limit_per_minute: 60,
        daily_quota: 0, daily_quota_alert_threshold: 80,
        api_key_encrypted: 'cipher', created_at: new Date(), updated_at: new Date(),
      },
      {
        id: 2, name: 'disabled-prov', display_name: 'Disabled', deployment_type: 'cloud', api_format: 'openai-completions',
        api_base_url: 'https://example.invalid/v1', default_model: 'off-model',
        models_supported: [{ id: 'off-model', name: 'Off' }],
        context_window: 32_768, supports_function_call: true, supports_vision: false,
        input_cost_per_1k: 0, output_cost_per_1k: 0, enabled: false, is_default: false,
        temperature: 0.2, max_tokens: 4096, timeout_ms: 30_000, rate_limit_per_minute: 60,
        daily_quota: 0, daily_quota_alert_threshold: 80,
        api_key_encrypted: 'cipher', created_at: new Date(), updated_at: new Date(),
      },
    ];
    const store = {
      getAllProviders: async () => providers,
      getSceneBindings: async () => [],
      getProviderApiKey: async () => 'fixture-key',
    };
    const switched = await createAgentProviderForModel(store, 'deepseek/deepseek-v4-pro');
    expect(switched.getDefaultModel()).toBe('deepseek-v4-pro');
    expect(switched.getModelCapabilities?.('deepseek-v4-pro')?.preferredTemperature).toBe(0.3);

    await expect(createAgentProviderForModel(store, 'disabled-prov/off-model')).rejects.toThrow(/不可用或已禁用/);
    await expect(createAgentProviderForModel(store, 'nonexistent/model')).rejects.toThrow(/不可用或已禁用/);
  });

  it('derives clean, credential-redacted session titles from first message', () => {
    expect(deriveSessionTitle('排查 10.17.104.64 MySQL 慢查询与连接池耗尽问题')).toBe('排查 10.17.104.64 MySQL 慢查…');
    expect(deriveSessionTitle('', true)).toBe('图片对话');
    expect(deriveSessionTitle('   ', false)).toBe('新会话');
    expect(deriveSessionTitle('使用 password=SyntheticVal999 登录主机')).not.toContain('SyntheticVal999');
    expect(deriveSessionTitle(`连接 ${'mysql' + '://root:' + 'SyntheticDbPass@10.0.0.1:3306'}`)).not.toContain('SyntheticDbPass');
    expect(deriveSessionTitle('主库密码：SyntheticCnPass 请巡检')).not.toContain('SyntheticCnPass');
    expect(deriveSessionTitle('尝试用root/SyntheticSshPass登录10.17.104.64')).not.toContain('SyntheticSshPass');
    expect(deriveSessionTitle('核对 pwd=SyntheticPwdVal 的连接')).not.toContain('SyntheticPwdVal');
  });
});
