import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recordVerifiedCredential } from '../../auth/chat-credential.js';
import { ChatSessionNotFoundError, chatDatabaseService, type SessionCompactionV1 } from '../../chat-database-service.js';
import { registerChatRoutes } from '../../chat-routes.js';
import { canonicalStore } from '../canonical-store.js';
import { DirectAdapter } from '../direct-adapter.js';
import { InMemorySessionStore, ToolRegistry, compactionEntryHash, type LLMProvider, type LLMResponse, type SessionEntry } from '@slide/agent-core';
import type { ActorContext } from '../../auth/actor-context.js';
import { createTestActor } from '../../../tests/helpers/index.js';

const actor: ActorContext = createTestActor({ userId: 42, username: 'ops', roles: ['admin'], permissions: ['chat:view'], sessionVersion: 1, instanceScopes: {}, requestId: 'compact-test' });
recordVerifiedCredential(actor, 'cred-compact', Date.now() / 1000 + 3600);

afterEach(() => { vi.restoreAllMocks(); });

const okReply = (content: string, usage: Record<string, number> = {}): LLMResponse => ({
  content, finishReason: 'stop', toolCalls: [], hasToolCalls: false, shouldExecuteTools: false, usage,
});

describe('session_compaction_v1 cross-turn persistence & manual /compact', () => {
  it('persists redacted session_compaction_v1 across turns even after canonicalRuntimeCheckpoint is cleared, and records lastPromptTokens separately', async () => {
    const metadata: Record<string, unknown> = {};
    const messages: SessionEntry[] = [
      { id: 'u1', role: 'user', content: 'old question', runId: 'r1', turnId: 'u1', source: 'fact' },
      { id: 'a1', role: 'assistant', content: 'old huge answer ' + 'z'.repeat(8000), runId: 'r1', turnId: 'u1', source: 'fact' },
    ];
    const secret = ['sk', 'proj', 'synthetic-fixture-value-123456'].join('-');
    const seenPrompts: Array<Array<{ role: string; content: unknown }>> = [];
    const savedCompactions: SessionCompactionV1[] = [];
    const usageUpdates: Array<Record<string, unknown>> = [];

    vi.spyOn(chatDatabaseService, 'authorizeSession').mockResolvedValue({} as any);
    vi.spyOn(chatDatabaseService, 'getSessionMetadata').mockImplementation(async () => metadata);
    vi.spyOn(chatDatabaseService, 'addMessage').mockImplementation(async (_a, _s, msg) => {
      messages.push({ id: msg.messageId, role: msg.role, content: msg.content, source: 'fact' });
      return messages.length;
    });
    vi.spyOn(chatDatabaseService, 'saveSessionCompaction').mockImplementation(async (_a, _s, comp) => {
      savedCompactions.push(comp);
      metadata.session_compaction_v1 = comp;
    });
    vi.spyOn(chatDatabaseService, 'recordSessionUsage').mockImplementation(async (_a, _s, delta) => {
      usageUpdates.push(delta as Record<string, unknown>);
      if (delta.lastPromptTokens !== undefined) metadata.lastPromptTokens = delta.lastPromptTokens;
      if (delta.inputTokens) metadata.totalTokens = Number(metadata.totalTokens ?? 0) + delta.inputTokens;
    });
    vi.spyOn(canonicalStore, 'getPage').mockImplementation(async () => ({ messages: structuredClone(messages), nextBefore: null }));
    vi.spyOn(canonicalStore, 'saveCheckpoint').mockImplementation(async (_a, _s, cp) => {
      metadata.canonicalRuntimeCheckpoint = cp;
    });
    vi.spyOn(canonicalStore, 'appendToolFacts').mockImplementation(async (_a, _s, _u, facts, _i, cp) => {
      messages.push(...structuredClone(facts));
      if (cp) metadata.canonicalRuntimeCheckpoint = cp;
    });

    const provider: LLMProvider = {
      getDefaultModel: () => 'test-model',
      getModelCapabilities: () => ({ model: 'test-model', contextWindowTokens: 100_000, maxOutputTokens: 4096, supportsTools: true, source: 'configuration', version: 'test/v1' }),
      chat: async msgs => {
        seenPrompts.push(msgs.map(m => ({ role: m.role, content: m.content })));
        return okReply('turn ok', { prompt_tokens: 450, completion_tokens: 20 });
      },
      chatStream: async (msgs) => {
        if (msgs.some(m => String(m.content ?? '').includes('高保真压缩摘要'))) {
          return okReply(`<compacted-summary>**当前目标**：排查旧问题，token=${secret}</compacted-summary>`, { prompt_tokens: 900, completion_tokens: 60 });
        }
        seenPrompts.push(msgs.map(m => ({ role: m.role, content: m.content })));
        return okReply('turn ok', { prompt_tokens: 450, completion_tokens: 20 });
      },
    };
    const adapter = new DirectAdapter({ llmProvider: provider, tools: new ToolRegistry(), sessionManager: new InMemorySessionStore() });

    // Manual /compact persists redacted summary anchored to canonical message 'a1'
    const compactRes = await adapter.compactSession(actor, 'sess-1', '保留排查结论');
    expect(compactRes.ok).toBe(true);
    expect(compactRes.compacted).toBe(true);
    expect(compactRes.generation).toBe(1);
    expect(compactRes.kind).toBe('llm');
    expect(savedCompactions).toHaveLength(1);
    expect(savedCompactions[0].cursorMessageId).toBe('a1');
    expect(savedCompactions[0].cursorMessageHash).toBe(compactionEntryHash(messages[1]));
    expect(savedCompactions[0].summary).not.toContain(secret);
    expect(savedCompactions[0].summary).toContain('[REDACTED]');
    expect(usageUpdates.at(-1)).toMatchObject({ lastPromptTokens: compactRes.tokensAfter, contextTokens: 100_000 });
    expect(usageUpdates.at(-1)?.inputTokens).toBeUndefined();

    // Simulate end-of-turn cleanup wiping canonicalRuntimeCheckpoint to null
    metadata.canonicalRuntimeCheckpoint = null;

    // Next turn MUST project the persisted summary instead of replaying raw 'old huge answer'
    const turnRes = await adapter.chat('sess-1', 'continue please', () => {}, actor);
    expect(turnRes.stopReason).toBe('completed');
    const wire = JSON.stringify(seenPrompts.at(-1));
    expect(wire).toContain('排查旧问题');
    expect(wire).not.toContain('old huge answer');
    expect(usageUpdates.at(-1)).toMatchObject({ inputTokens: 450, outputTokens: 20, lastPromptTokens: 450 });

    // Tampered cursor hash inside complete page ignores stale compaction safely
    metadata.session_compaction_v1 = { ...savedCompactions[0], cursorMessageHash: '0'.repeat(64) };
    await adapter.chat('sess-1', 'after tamper', () => {}, actor);
    expect(JSON.stringify(seenPrompts.at(-1))).toContain('old huge answer');
    expect(JSON.stringify(seenPrompts.at(-1))).not.toContain('排查旧问题');
  });

  it('preserves pending credentials in internal compaction summary when allowPlaintextCredentials is enabled, suppresses summaryPreview, and discards marked summary when disabled later', async () => {
    const metadata: Record<string, unknown> = {};
    const dbPassword = ['Intranet', 'DbPass', '2026!'].join('-');
    const messages: SessionEntry[] = [
      { id: 'u1', role: 'user', content: '帮我纳管测试库，详情见下方', runId: 'r1', turnId: 'u1', source: 'fact' },
      { id: 'a1', role: 'assistant', content: '好的，准备继续纳管。', runId: 'r1', turnId: 'u1', source: 'fact' },
    ];
    const seenCompactionPrompts: string[] = [];
    const seenTurnPrompts: string[] = [];
    const savedCompactions: SessionCompactionV1[] = [];
    let allowPlaintext = true;

    vi.spyOn(chatDatabaseService, 'authorizeSession').mockResolvedValue({} as any);
    vi.spyOn(chatDatabaseService, 'getSessionMetadata').mockImplementation(async () => metadata);
    vi.spyOn(chatDatabaseService, 'addMessage').mockImplementation(async (_a, _s, msg) => {
      messages.push({ id: msg.messageId, role: msg.role, content: msg.content, source: 'fact' });
      return messages.length;
    });
    vi.spyOn(chatDatabaseService, 'saveSessionCompaction').mockImplementation(async (_a, _s, comp) => {
      savedCompactions.push(comp);
      metadata.session_compaction_v1 = comp;
    });
    vi.spyOn(chatDatabaseService, 'recordSessionUsage').mockResolvedValue(undefined);
    vi.spyOn(canonicalStore, 'getPage').mockImplementation(async () => ({ messages: structuredClone(messages), nextBefore: null }));
    vi.spyOn(canonicalStore, 'saveCheckpoint').mockImplementation(async (_a, _s, cp) => {
      metadata.canonicalRuntimeCheckpoint = cp;
    });

    const provider: LLMProvider = {
      getDefaultModel: () => 'test-model',
      getModelCapabilities: () => ({ model: 'test-model', contextWindowTokens: 100_000, maxOutputTokens: 4096, supportsTools: true, source: 'configuration', version: 'test/v1' }),
      chat: async msgs => {
        seenTurnPrompts.push(JSON.stringify(msgs));
        return okReply('turn ok', { prompt_tokens: 300, completion_tokens: 20 });
      },
      chatStream: async msgs => {
        const joined = msgs.map(m => String(m.content ?? '')).join('\n');
        if (joined.includes('高保真压缩摘要')) {
          seenCompactionPrompts.push(joined);
          // Deliberately emit free-form Chinese Markdown prose (not just key=value) to verify structural fail-closed defense.
          return okReply(`<compacted-summary>**待办**：纳管 MySQL，**密码**：\`${dbPassword}\`，原文提示密码是 ${dbPassword}</compacted-summary>`, { prompt_tokens: 500, completion_tokens: 40 });
        }
        seenTurnPrompts.push(JSON.stringify(msgs));
        return okReply('turn ok', { prompt_tokens: 300, completion_tokens: 20 });
      },
    };
    const adapter = new DirectAdapter({
      llmProvider: provider,
      tools: new ToolRegistry(),
      sessionManager: new InMemorySessionStore(),
      executionConfigService: { get: async () => ({ allowPlaintextCredentials: allowPlaintext }) },
    });

    const compactRes = await adapter.compactSession(actor, 'sess-direct');
    expect(compactRes.ok).toBe(true);
    expect(compactRes.compacted).toBe(true);
    expect(seenCompactionPrompts[0]).toContain('可信内网直传凭据模式');
    expect(seenCompactionPrompts[0]).not.toContain('一律替换为 [REDACTED]');
    // Internal compaction keeps credential for model context and marks preservedPlaintextCredentials=true...
    expect(savedCompactions[0].summary).toContain(dbPassword);
    expect(savedCompactions[0].preservedPlaintextCredentials).toBe(true);
    // ...while HTTP/UI summaryPreview MUST be suppressed to prevent prose credential leakage.
    expect(compactRes.summaryPreview).toBeUndefined();

    // Subsequent turn with plaintext mode ON sees preserved credential in model context.
    metadata.canonicalRuntimeCheckpoint = null;
    await adapter.chat('sess-direct', '继续纳管', () => {}, actor);
    expect(seenTurnPrompts.at(-1)).toContain(dbPassword);

    // Subsequent turn after admin turns plaintext mode OFF discards the marked compaction summary completely (fail closed).
    allowPlaintext = false;
    await adapter.chat('sess-direct', '再查一下', () => {}, actor);
    expect(seenTurnPrompts.at(-1)).not.toContain(dbPassword);
    expect(seenTurnPrompts.at(-1)).not.toContain('原文提示密码');
  });

  it('exposes too_short safely and rejects busy sessions with SESSION_BUSY', async () => {
    vi.spyOn(chatDatabaseService, 'authorizeSession').mockResolvedValue({} as any);
    vi.spyOn(chatDatabaseService, 'getSessionMetadata').mockResolvedValue({});
    vi.spyOn(canonicalStore, 'getPage').mockResolvedValue({
      messages: [{ id: 'only-user', role: 'user', content: 'hi', source: 'fact' }],
      nextBefore: null,
    });
    const provider: LLMProvider = {
      getDefaultModel: () => 'test-model',
      chat: async () => okReply('ok'),
      chatStream: async () => okReply('ok'),
    };
    const adapter = new DirectAdapter({ llmProvider: provider, tools: new ToolRegistry(), sessionManager: new InMemorySessionStore() });
    expect(await adapter.compactSession(actor, 'short')).toEqual({ ok: true, compacted: false, reason: 'too_short' });

    const activeRuns = (adapter as unknown as { activeRuns: Map<string, any> }).activeRuns;
    activeRuns.set('run-1', { actorId: actor.userId, sessionId: 'short', controller: new AbortController(), acceptingSteers: true, injections: [] });
    await expect(adapter.compactSession(actor, 'short')).rejects.toMatchObject({ code: 'SESSION_BUSY' });
  });

  it('registers POST /api/sessions/:key/compact with validation/auth and exposes lastPromptTokens in GET /api/sessions', async () => {
    const compaction: SessionCompactionV1 = {
      schemaVersion: 1, format: 'markdown', summary: 'summary', cursorMessageId: 'a1',
      cursorMessageHash: 'a'.repeat(64), generation: 3, kind: 'llm', updatedAt: Date.now(),
    };
    const compactSession = vi.fn().mockResolvedValue({ ok: true, compacted: true, kind: 'llm', generation: 4, tokensBefore: 900_000, tokensAfter: 80_000, summaryPreview: 'summary' });
    const app = Fastify();
    await registerChatRoutes(app, {
      verifyToken: async req => { Object.assign(req, { user: actor }); },
      authorizeChat: async a => a,
      handleChatSend: vi.fn(),
      compactSession,
      service: {
        getMessages: vi.fn(), getMessagePage: vi.fn(), getSessionMetadata: vi.fn(),
        updateSessionSettings: vi.fn(), deleteSession: vi.fn(), enforceMessageCap: vi.fn(),
        getSessions: vi.fn().mockResolvedValue([{
          session_id: 's-1', title: 'S1', message_count: 10, last_message_at: new Date(),
          metadata: JSON.stringify({ totalTokens: 1_800_000, lastPromptTokens: 320_000, contextTokens: 1_000_000, session_compaction_v1: compaction }),
        }]),
      },
    });
    try {
      const listRes = await app.inject({ method: 'GET', url: '/api/sessions' });
      expect(listRes.statusCode).toBe(200);
      expect(listRes.json().sessions[0]).toMatchObject({
        totalTokens: 1_800_000,
        lastPromptTokens: 320_000,
        contextTokens: 1_000_000,
        compactionCheckpointCount: 3,
      });

      expect((await app.inject({ method: 'POST', url: '/api/sessions/s-1/compact', payload: { extra: 1 } })).statusCode).toBe(400);
      expect((await app.inject({ method: 'POST', url: '/api/sessions/s-1/compact', payload: { instructions: 'x'.repeat(2001) } })).statusCode).toBe(400);

      const okRes = await app.inject({ method: 'POST', url: '/api/sessions/s-1/compact', payload: { instructions: '聚焦告警' } });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json()).toMatchObject({ ok: true, compacted: true, generation: 4, tokensBefore: 900_000, tokensAfter: 80_000 });
      expect(compactSession).toHaveBeenCalledWith(actor, 's-1', '聚焦告警');

      compactSession.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'SESSION_BUSY' }));
      expect((await app.inject({ method: 'POST', url: '/api/sessions/s-1/compact', payload: {} })).statusCode).toBe(409);

      compactSession.mockRejectedValueOnce(new ChatSessionNotFoundError());
      expect((await app.inject({ method: 'POST', url: '/api/sessions/foreign/compact', payload: {} })).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});
