import { recordVerifiedCredential } from '../../auth/chat-credential.js';
import { actorContextService } from '../../auth/actor-context.js';
/**
 * DirectAdapter Unit Tests
 *
 * Tests DirectAdapter implementation:
 * - Instantiation with mock dependencies
 * - start() creates WS server (idempotent)
 * - chat() produces streaming events
 * - invoke() returns InvokeResult
 * - listTools() returns registered tools
 * - capabilities() returns expected shape
 *
 * Uses mock LLMProvider (no real SDK calls).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolRegistry } from '@slide/agent-core';
import type { LLMProvider, LLMResponse, LLMCallOptions, StreamCallbacks, Message, ToolSchema } from '@slide/agent-core';
import { PlatformUnavailableError } from '../../lifecycle/platform-unavailable.js';
import { DirectAdapter } from '../direct-adapter.js';
import type { ChatEvent } from '../types.js';
import { WebSocket } from 'ws';
import { executeToolWithPolicy } from '../../tools/policy.js';
import type { ActorContext } from '../../auth/actor-context.js';
import type { AnyAgentTool } from '../../tools/types.js';
import { chatDatabaseService } from '../../chat-database-service.js';
import { createActorBoundToolRegistry, createCronToolRegistry, loadPlatformTools } from '../get-agent-engine.js';
import { canonicalStore } from '../canonical-store.js';
import { agentRunService } from '../agent-run-service.js';
import { instanceDatabaseService } from '../../instance-database-service.js';
import { completeAnalysisTool } from '../../tools/generated/slide-self-mgmt/complete_analysis.js';
import { platformLogs } from '../../platform/structured-log-evidence-adapter.js';

// Persistence-boundary mocks; these tests exercise transport/tool policy.
// Real actor-scoped canonical SQL and failure recovery use the MySQL qualification.
beforeEach(() => {
  vi.spyOn(actorContextService, 'revalidateActor').mockImplementation(async actor => actor);
  vi.spyOn(canonicalStore, 'getPage').mockResolvedValue({ messages: [], nextBefore: null });
  vi.spyOn(canonicalStore, 'appendToolFacts').mockResolvedValue(undefined);
  vi.spyOn(canonicalStore, 'saveCheckpoint').mockResolvedValue(undefined);
});
afterEach(() => vi.restoreAllMocks());

// ── Mock LLMProvider — returns hardcoded responses ──

class MockLLMProvider implements LLMProvider {
  getModelCapabilities(model = this.getDefaultModel()) {
    return { model, contextWindowTokens: 200_000, preferredOutputTokens: 4096,
      source: 'configuration' as const, version: 'test-fixture/v1' };
  }
  getDefaultModel(): string {
    return 'mock-model';
  }

  async chat(
    _messages: Message[],
    _tools: ToolSchema[],
    _options?: LLMCallOptions,
  ): Promise<LLMResponse> {
    return {
      content: 'Mock response content.',
      finishReason: 'stop',
      toolCalls: [],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
      shouldExecuteTools: false,
      hasToolCalls: false,
    };
  }

  async chatStream(
    _messages: Message[],
    _tools: ToolSchema[],
    callbacks: StreamCallbacks,
    _options?: LLMCallOptions,
  ): Promise<LLMResponse> {
    await callbacks.onContentDelta('Mock streaming response.');
    return {
      content: 'Mock streaming response.',
      finishReason: 'stop',
      toolCalls: [],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
      shouldExecuteTools: false,
      hasToolCalls: false,
    };
  }
}

class ThinkingStreamingProvider extends MockLLMProvider {
  override async chatStream(
    _messages: Message[],
    _tools: ToolSchema[],
    callbacks: StreamCallbacks,
    _options?: LLMCallOptions,
  ): Promise<LLMResponse> {
    await callbacks.onThinkingDelta?.('first reason');
    await callbacks.onThinkingDelta?.(' second reason');
    await callbacks.onContentDelta('final answer');
    return {
      content: 'final answer',
      finishReason: 'stop',
      toolCalls: [],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
      shouldExecuteTools: false,
      hasToolCalls: false,
    };
  }
}

class CapturingMessagesProvider extends MockLLMProvider {
  seenMessages: Message[] = [];

  override async chatStream(
    messages: Message[],
    _tools: ToolSchema[],
    callbacks: StreamCallbacks,
    _options?: LLMCallOptions,
  ): Promise<LLMResponse> {
    this.seenMessages = messages;
    await callbacks.onContentDelta('single user context');
    return {
      content: 'single user context',
      finishReason: 'stop',
      toolCalls: [],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
      shouldExecuteTools: false,
      hasToolCalls: false,
    };
  }
}

class ToolCallingProvider extends MockLLMProvider {
  private calls = 0;
  override async chat(): Promise<LLMResponse> {
    if (this.calls++ === 0) {
      return {
        content: null,
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'call-1', name: 'dangerous_tool', arguments: {} }],
        usage: {},
        shouldExecuteTools: true,
        hasToolCalls: true,
      };
    }
    return {
      content: 'Tool request completed.',
      finishReason: 'stop',
      toolCalls: [],
      usage: {},
      shouldExecuteTools: false,
      hasToolCalls: false,
    };
  }

  override async chatStream(
    _messages: Message[],
    _tools: ToolSchema[],
    _callbacks: StreamCallbacks,
    _options?: LLMCallOptions,
  ): Promise<LLMResponse> {
    return this.chat();
  }
}

class CatalogToolCallingProvider extends MockLLMProvider {
  private calls = 0;

  constructor(private readonly toolName: string, private readonly args: Record<string, unknown>) {
    super();
  }

  override async chat(): Promise<LLMResponse> {
    if (this.calls++ === 0) {
      return {
        content: null,
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'catalog-call-1', name: this.toolName, arguments: this.args }],
        usage: {},
        shouldExecuteTools: true,
        hasToolCalls: true,
      };
    }
    return {
      content: 'Catalog policy was evaluated.', finishReason: 'stop', toolCalls: [], usage: {},
      shouldExecuteTools: false, hasToolCalls: false,
    };
  }

  override async chatStream(): Promise<LLMResponse> {
    return this.chat();
  }
}

class FailingProvider extends MockLLMProvider {
  override async chat(): Promise<LLMResponse> {
    return {
      content: null,
      finishReason: 'error',
      toolCalls: [],
      usage: {},
      shouldExecuteTools: false,
      hasToolCalls: false,
      errorKind: 'provider_error',
      error: 'Provider failed',
    };
  }

  override async chatStream(): Promise<LLMResponse> {
    return this.chat();
  }
}

class CapturingInvokeProvider extends MockLLMProvider {
  seenTools: ToolSchema[] = [];

  override async chat(
    _messages: Message[],
    tools: ToolSchema[],
    _options?: LLMCallOptions,
  ): Promise<LLMResponse> {
    this.seenTools = tools;
    return super.chat(_messages, tools, _options);
  }
}

const completionEnvelope = {
  schemaVersion: 1,
  analysisType: 'fault_diagnosis',
  subject: { type: 'instance', id: 7 },
  conclusions: ['Bound conclusion'],
  hypotheses: [],
  evidenceRefs: [],
  confidence: 0.8,
  recommendations: [],
  displayMarkdown: '# Bound analysis',
  provenance: { modelVersion: 'test', promptVersion: 'test', toolVersions: {} },
  createdAt: '2026-08-10T00:00:00.000Z',
};

class AnalysisCompletionProvider extends MockLLMProvider {
  private calls = 0;

  constructor(private readonly requestedAnalysisId: number) {
    super();
  }

  override async chat(): Promise<LLMResponse> {
    if (this.calls++ === 0) {
      return {
        content: null,
        finishReason: 'tool_calls',
        toolCalls: [{
          id: 'analysis-completion-call',
          name: 'slide_complete_analysis',
          arguments: { analysisId: this.requestedAnalysisId, envelope: completionEnvelope },
        }],
        usage: {},
        shouldExecuteTools: true,
        hasToolCalls: true,
      };
    }
    return {
      content: 'Analysis completion attempted.',
      finishReason: 'stop',
      toolCalls: [],
      usage: {},
      shouldExecuteTools: false,
      hasToolCalls: false,
    };
  }

  override async chatStream(): Promise<LLMResponse> {
    return this.chat();
  }
}

// ── Helper: create a DirectAdapter with a mock registry and provider ──

function createMockAdapter(tools?: ToolRegistry): DirectAdapter {
  const registry = tools || new ToolRegistry();

  if (!registry.has('test_tool')) {
    registry.register({
      name: 'test_tool',
      description: 'A test tool',
      parameters: {
        type: 'object',
        properties: {
          input: { type: 'string', description: 'Input parameter' },
        },
        required: ['input'],
      },
      readOnly: true,
      concurrencySafe: true,
      exclusive: false,
      async execute(params: Record<string, unknown>): Promise<unknown> {
        return `Executed with: ${params.input}`;
      },
    });
  }

  return isolatedAdapter({
    tools: registry,
    llmProvider: new MockLLMProvider(),
  });
}

// Persisted runtime deadlines must never leak between independent fixtures/reruns.
const workspaces: string[] = [];
function isolatedAdapter(options: ConstructorParameters<typeof DirectAdapter>[0]): DirectAdapter {
  const workspace = mkdtempSync(join(tmpdir(), 'direct-adapter-test-'));
  workspaces.push(workspace);
  return new DirectAdapter({ workspace, ...options });
}

// Track adapters for cleanup
const adaptersToCleanup: DirectAdapter[] = [];

afterEach(async () => {
  for (const a of adaptersToCleanup) {
    await a.dispose();
  }
  adaptersToCleanup.length = 0;
  for (const workspace of workspaces.splice(0)) rmSync(workspace, { recursive: true, force: true });
});

// ── Tests ──

describe('DirectAdapter', () => {
  it('carries the same ordered projection through model EOF and terminal without inventing durability', async () => {
    const adapter = createMockAdapter(); adaptersToCleanup.push(adapter);
    const events: ChatEvent[] = [];
    await adapter.chat('projection-session', 'hello', event => { events.push(event); });
    const text = events.find(e => e.type === 'text_delta') as any;
    expect(text.projection?.operations).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'part.start' })]));
    const complete = events.find(e => e.type === 'complete') as any;
    expect(complete.messageParts?.parts).toEqual(expect.arrayContaining([expect.objectContaining({ generation: 'ended' })]));
    expect(complete.messageParts?.parts.every((p: any) => p.status !== 'completed' || p.durable)).toBe(true);
  });
  it('serializes chat runs for the same session key', async () => {
    const adapter = createMockAdapter();
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let call = 0;
    (adapter as any).runChat = async (_sessionKey: string, message: string) => {
      call += 1;
      order.push(`start:${message}`);
      if (call === 1) await firstStarted;
      order.push(`end:${message}`);
      return { finalContent: message, usage: {}, stopReason: 'completed' };
    };

    const first = adapter.chat('same-session', 'first', () => {});
    await Promise.resolve();
    const second = adapter.chat('same-session', 'second', () => {});
    await Promise.resolve();
    expect(order).toEqual(['start:first']);
    releaseFirst();
    await Promise.all([first, second]);
    expect(order).toEqual(['start:first', 'end:first', 'start:second', 'end:second']);
  });

  describe('instantiation', () => {
    it('should compile and be instantiated with mock ToolRegistry + mock LLMProvider', () => {
      const adapter = createMockAdapter();
      expect(adapter).toBeDefined();
      expect(adapter.listTools()).toHaveLength(1);
    });

    it('should accept empty ToolRegistry', () => {
      const empty = new ToolRegistry();
      const adapter = isolatedAdapter({
        tools: empty,
        llmProvider: new MockLLMProvider(),
      });
      expect(adapter.listTools()).toHaveLength(0);
    });
  });

  describe('WS ingress regressions', () => {
    const clients: WebSocket[] = [];
    afterEach(() => {
      for (const client of clients) client.terminate();
      clients.length = 0;
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });

    async function connect(authenticateAccessToken = vi.fn().mockResolvedValue(recordVerifiedCredential({ userId: 1, username: 'fixture', permissions: ['chat:view'], roles: [], sessionVersion: 1, instanceScopes: {}, requestId: 'fixture' }, 'fixture-token', Math.floor(Date.now() / 1000) + 3600))) {
      vi.stubEnv('AGENT_WS_PORT', '0');
      vi.stubEnv('AGENT_WS_AUTH_TIMEOUT_MS', '1000');
      vi.stubEnv('JWT_SECRET_KEY', 'test-secret-for-ws-ingress');
      const adapter = isolatedAdapter({
        tools: new ToolRegistry(), llmProvider: new MockLLMProvider(),
        actorContextService: { authenticateAccessToken, revalidateActor: vi.fn().mockImplementation(async actor => actor) },
      });
      adaptersToCleanup.push(adapter);
      expect(adapter.isWebSocketListening()).toBe(false);
      await adapter.start();
      const server = (adapter as any).wsServer;
      if (!server.address()) await new Promise<void>(resolve => server.once('listening', resolve));
      expect(adapter.isWebSocketListening()).toBe(true);
      const client = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
      clients.push(client);
      await new Promise<void>((resolve, reject) => { client.once('open', resolve); client.once('error', reject); });
      const socket = [...server.clients][0] as WebSocket;
      const handle = (value: unknown) => Promise.resolve(socket.listeners('message')[0].call(socket, Buffer.from(JSON.stringify(value))));
      return { adapter, client, socket, handle, authenticateAccessToken };
    }

    it('MAX-684 resource revocation clears investigation views without expiring the login', async () => {
      const { adapter, socket, handle } = await connect();
      await handle({ type: 'auth', token: 'test-token' });
      const watches = (adapter as any).investigationWatches;
      let peer: any;
      vi.spyOn(watches, 'watch').mockImplementation(async value => { peer = value; });
      const unwatch = vi.spyOn(watches, 'unwatch');
      const send = vi.spyOn(socket, 'send');
      const close = vi.spyOn(socket, 'close');
      await handle({ type: 'investigation.watch', id: '11111111-1111-4111-8111-111111111111' });
      expect(peer).toBeDefined();
      peer.close('authority_revoked');
      expect(unwatch).toHaveBeenCalledWith(peer);
      await vi.waitFor(() => expect(send).toHaveBeenCalledWith(JSON.stringify({ type: 'investigation.error', code: 'INVESTIGATION_NOT_FOUND' }), expect.any(Function)));
      expect(close).not.toHaveBeenCalled();
      expect((socket as any)._authState).toBe('authenticated');
      // The same authenticated transport remains usable, without a second auth.
      send.mockClear();
      await handle({ type: 'unknown' });
      await vi.waitFor(() => expect(send).toHaveBeenCalled());
      peer.close('observation_unavailable');
      expect(close).toHaveBeenCalledWith(1011, 'Investigation observation unavailable');
    });

    it.each([null, [], 'text', 1, true, {}, { type: 42 }])('rejects invalid message envelopes: %j', async value => {
      const { socket, handle, authenticateAccessToken } = await connect();
      const send = vi.spyOn(socket, 'send');
      await expect(handle(value)).resolves.toBeUndefined();
      expect(send).toHaveBeenCalledWith(JSON.stringify({ type: 'error', error: 'Invalid message envelope' }), expect.any(Function));
      expect(authenticateAccessToken).not.toHaveBeenCalled();
      await handle({ type: 'auth', token: 'test-token' });
      expect(send).toHaveBeenCalledWith(JSON.stringify({ type: 'auth_ok' }), expect.any(Function));
    });

    it('contains handler failures to one connection without leaking exception text', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const record = vi.spyOn(platformLogs, 'record');
      const { socket, handle } = await connect();
      await handle({ type: 'auth', token: 'test-token' });
      vi.spyOn(socket, 'send').mockImplementationOnce(() => { throw new Error('private-token-in-error'); });
      const terminate = vi.spyOn(socket, 'terminate');
      await expect(handle({ type: 'unknown' })).resolves.toBeUndefined();
      expect(terminate).toHaveBeenCalled();
      expect(record).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'stream.delivery_failed', errorCode: 'WS_WRITE_FAILED' }));
      expect(JSON.stringify(error.mock.calls)).not.toContain('private-token-in-error');
      const healthy = await connect();
      const send = vi.spyOn(healthy.socket, 'send');
      await healthy.handle({ type: 'auth', token: 'test-token' });
      expect(send).toHaveBeenCalledWith(JSON.stringify({ type: 'auth_ok' }), expect.any(Function));
    });

    it.each(['failed', 'closed'])('deduplicates delayed writes through the real WS ingress (%s, #303)', async outcome => {
      const { socket, client, handle } = await connect();
      await handle({ type: 'auth', token: 'test-token' });
      const record = vi.spyOn(platformLogs, 'record');
      const callbacks: Array<(error?: Error) => void> = [];
      vi.spyOn(socket, 'send').mockImplementation((_data, callback: any) => { callbacks.push(callback); });
      const terminate = vi.spyOn(socket, 'terminate');
      for (let i = 0; i < 3; i++) client.send(JSON.stringify({ type: 'unknown' }));
      await vi.waitFor(() => expect(callbacks).toHaveLength(3));
      if (outcome === 'closed') {
        const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
        client.close(1000);
        await closed;
      }
      callbacks.forEach(callback => callback(new Error('private-disconnect-detail')));
      const failures = record.mock.calls.filter(([entry]) => entry.eventType === 'stream.delivery_failed');
      expect(failures).toHaveLength(outcome === 'failed' ? 1 : 0);
      expect(terminate).toHaveBeenCalledTimes(outcome === 'failed' ? 1 : 0);
      if (outcome === 'failed') expect(failures[0][0]).toMatchObject({ errorCode: 'WS_WRITE_FAILED' });
      expect(JSON.stringify(failures)).not.toContain('private-disconnect-detail');
    });

    it.each(['unauthenticated', 'authenticating'])('expires %s connections and ignores late auth results', async state => {
      let resolveAuth!: (actor: any) => void;
      const authenticate = vi.fn(() => new Promise<any>(resolve => { resolveAuth = resolve; }));
      const { socket, handle } = await connect(authenticate);
      const send = vi.spyOn(socket, 'send');
      const close = vi.spyOn(socket, 'close');
      const pending = state === 'authenticating' ? handle({ type: 'auth', token: 'test-token' }) : undefined;
      await vi.waitFor(() => expect(close).toHaveBeenCalledWith(4001, 'Authentication timeout'), { timeout: 2000 });
      if (pending) { resolveAuth({ userId: 1 }); await pending; }
      expect(send).not.toHaveBeenCalledWith(JSON.stringify({ type: 'auth_ok' }));
    });

    it('keeps authenticated connections open after the auth deadline', async () => {
      const { socket, handle } = await connect();
      await handle({ type: 'auth', token: 'test-token' });
      await new Promise(resolve => setTimeout(resolve, 1100));
      expect(socket.readyState).toBe(WebSocket.OPEN);
    });

    it('correlates protocol errors with connection endpoints and retains ws error codes', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const record = vi.spyOn(platformLogs, 'record');
      const { adapter, client } = await connect();
      const opened = record.mock.calls.find(([entry]) => entry.eventType === 'connection.opened')![0];
      const server = (adapter as any).wsServer;
      const healthy = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
      clients.push(healthy);
      await new Promise<void>((resolve, reject) => { healthy.once('open', resolve); healthy.once('error', reject); });
      healthy.send(JSON.stringify({ type: 'auth', token: 'healthy-token' }));
      await expect(new Promise<Record<string, unknown>>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('healthy peer authentication timed out')), 2_000);
        healthy.once('message', raw => { clearTimeout(timeout); resolve(JSON.parse(raw.toString())); });
      })).resolves.toEqual({ type: 'auth_ok' });
      const closed = new Promise<number>(resolve => client.once('close', resolve));
      // Raw bytes deliberately bypass WS framing; strict ws validation must still reject them.
      (client as any)._socket.write(Buffer.from([0x16, 0x03, 0x01, 0x00, 0x00]));
      expect(await closed).toBe(1002);
      expect(healthy.readyState).toBe(WebSocket.OPEN);
      expect(record).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'connection.error', correlationId: opened.correlationId, errorCode: 'WS_ERR_UNEXPECTED_RSV_2_3' }));
      const connected = JSON.parse(log.mock.calls.find(([label]) => label === '[DirectAdapter] WS client connected')![1] as string);
      expect(connected).toMatchObject({ connectionId: opened.correlationId, remotePort: expect.any(Number), localPort: expect.any(Number) });
      expect(error).toHaveBeenCalledWith('[DirectAdapter] WS error:', expect.stringContaining(opened.correlationId!));
    });
  });

  describe('start()', () => {
    const TEST_WS_PORT = 28992;

    it('records bounded WS lifecycle evidence without client close text', async () => {
      const record = vi.spyOn(platformLogs, 'record');
      process.env.AGENT_WS_PORT = String(TEST_WS_PORT);
      const adapter = createMockAdapter(); adaptersToCleanup.push(adapter);
      await adapter.start();
      const ws = new WebSocket(`ws://127.0.0.1:${TEST_WS_PORT}`);
      await new Promise<void>(resolve => ws.once('open', resolve));
      ws.close(1000, 'private-client-message');
      await new Promise<void>(resolve => ws.once('close', () => resolve()));
      await vi.waitFor(() => expect(record).toHaveBeenCalledWith(expect.objectContaining({ component: 'ws', eventType: 'connection.closed' })));
      expect(record).toHaveBeenCalledWith(expect.objectContaining({ component: 'ws', eventType: 'connection.opened' }));
      expect(JSON.stringify(record.mock.calls)).not.toContain('private-client-message');
      record.mockRestore();
    });

    it('should create a WebSocketServer on the specified port', async () => {
      process.env.AGENT_WS_PORT = String(TEST_WS_PORT);
      const adapter = createMockAdapter();
      adaptersToCleanup.push(adapter);

      await adapter.start();

      // Verify port is bound by trying to connect
      const ws = new WebSocket(`ws://127.0.0.1:${TEST_WS_PORT}`);
      await new Promise<void>((resolve, reject) => {
        ws.on('open', () => {
          ws.close();
          resolve();
        });
        ws.on('error', reject);
        setTimeout(() => reject(new Error('WS connection timed out')), 3000);
      });
    }, 10000);

    it('should be idempotent (repeated calls do not create a second server)', async () => {
      process.env.AGENT_WS_PORT = String(TEST_WS_PORT);
      const adapter = createMockAdapter();
      adaptersToCleanup.push(adapter);

      await adapter.start();
      await expect(adapter.start()).resolves.toBeUndefined();

      // Verify it still works
      const ws = new WebSocket(`ws://127.0.0.1:${TEST_WS_PORT}`);
      await new Promise<void>((resolve, reject) => {
        ws.on('open', () => {
          ws.close();
          resolve();
        });
        ws.on('error', reject);
        setTimeout(() => reject(new Error('WS connection timed out')), 3000);
      });
    }, 10000);

    it.each([
      [new Error('Session revoked'), 4001, 'Unauthorized'],
      [new PlatformUnavailableError(), 1013, 'Service unavailable'],
    ])('closes WS authentication failures with the right retry semantics (%s)', async (failure, code, reason) => {
      const port = 28995;
      const previousPort = process.env.AGENT_WS_PORT;
      const previousSecret = process.env.JWT_SECRET_KEY;
      process.env.AGENT_WS_PORT = String(port);
      process.env.JWT_SECRET_KEY = 'test-websocket-secret-that-is-long-enough';
      const authenticateAccessToken = vi.fn().mockRejectedValue(failure);
      const adapter = isolatedAdapter({
        tools: new ToolRegistry(),
        llmProvider: new MockLLMProvider(),
        actorContextService: {
          authenticateAccessToken,
          revalidateActor: vi.fn(),
        },
      });
      adaptersToCleanup.push(adapter);

      try {
        await adapter.start();
        const close = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}`);
          const timeout = setTimeout(() => reject(new Error('WebSocket revoked-token test timed out')), 5_000);
          ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: 'revoked-token' })));
          ws.on('close', (code, reason) => {
            clearTimeout(timeout);
            resolve({ code, reason: reason.toString() });
          });
          ws.on('error', (error) => {
            clearTimeout(timeout);
            reject(error);
          });
        });

        expect(authenticateAccessToken).toHaveBeenCalledWith(
          'revoked-token',
          process.env.JWT_SECRET_KEY,
          expect.any(String),
        );
        expect(close).toEqual({ code, reason });
      } finally {
        if (previousPort === undefined) delete process.env.AGENT_WS_PORT;
        else process.env.AGENT_WS_PORT = previousPort;
        if (previousSecret === undefined) delete process.env.JWT_SECRET_KEY;
        else process.env.JWT_SECRET_KEY = previousSecret;
      }
    }, 10_000);

    it('closes connected clients with 1012 during a graceful service restart', async () => {
      const port = 28996;
      const previousPort = process.env.AGENT_WS_PORT;
      process.env.AGENT_WS_PORT = String(port);
      const adapter = createMockAdapter();
      adaptersToCleanup.push(adapter);
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        await adapter.start();
        const ws = new WebSocket(`ws://127.0.0.1:${port}`);
        await new Promise<void>((resolve, reject) => {
          ws.once('open', resolve);
          ws.once('error', reject);
        });
        const close = new Promise<{ code: number; reason: string }>((resolve) => {
          ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
        });

        await adapter.dispose();

        await expect(close).resolves.toEqual({ code: 1012, reason: 'Service restart' });
        await vi.waitFor(() => expect(warning).toHaveBeenCalledWith(
          '[DirectAdapter] WebSocket closed',
          expect.stringContaining('"code":1012'),
        ));
      } finally {
        warning.mockRestore();
        if (previousPort === undefined) delete process.env.AGENT_WS_PORT;
        else process.env.AGENT_WS_PORT = previousPort;
      }
    }, 10_000);

    it('denies a production-catalog sensitive tool over the authenticated WebSocket transport', async () => {
      const port = 28993;
      const previousPort = process.env.AGENT_WS_PORT;
      const previousSecret = process.env.JWT_SECRET_KEY;
      process.env.AGENT_WS_PORT = String(port);
      process.env.JWT_SECRET_KEY = 'test-websocket-secret-that-is-long-enough';
      const viewer: ActorContext = Object.freeze({
        userId: 73,
        username: 'ws-catalog-viewer',
        roles: Object.freeze(['viewer']),
        permissions: Object.freeze(['chat:view']),
        sessionVersion: 1,
        instanceScopes: Object.freeze({}),
        requestId: 'ws-catalog-policy-test',
      });
      const metadata = vi.spyOn(chatDatabaseService, 'getSessionMetadata').mockResolvedValue(null);
      vi.spyOn(chatDatabaseService, 'authorizeSession').mockResolvedValue({} as any);
      const createSession = vi.spyOn(chatDatabaseService, 'createSession').mockResolvedValue({ session_id: 'ws-catalog-policy-session' } as any);
      const addMessage = vi.spyOn(chatDatabaseService, 'addMessage').mockResolvedValue(1);
      const decryptedInstanceLookup = vi.spyOn(instanceDatabaseService, 'getInstanceWithDecryptedPassword');
      const platformTools = await loadPlatformTools();
      const actorTools = createActorBoundToolRegistry(viewer);
      const protectedTool = actorTools.get('get_instance_connection');
      expect(protectedTool).toBeUndefined();
      const adapter = isolatedAdapter({
        tools: platformTools,
        toolsForActor: () => actorTools,
        llmProvider: new CatalogToolCallingProvider('get_instance_connection', { instance_id: 999_999 }),
        actorContextService: {
          authenticateAccessToken: vi.fn().mockResolvedValue(recordVerifiedCredential(viewer, 'unit-token', Math.floor(Date.now() / 1000) + 3600)),
          revalidateActor: vi.fn().mockResolvedValue(viewer),
        },
      });
      adaptersToCleanup.push(adapter);

      try {
        await adapter.start();
        const events = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
          const received: Array<Record<string, unknown>> = [];
          const ws = new WebSocket(`ws://127.0.0.1:${port}`);
          const timeout = setTimeout(() => {
            ws.close();
            reject(new Error('WebSocket catalog policy test timed out'));
          }, 5_000);
          ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: 'viewer-token' })));
          ws.on('message', (raw) => {
            const message = JSON.parse(raw.toString()) as Record<string, unknown>;
            received.push(message);
            if (message.type === 'auth_ok') {
              ws.send(JSON.stringify({ type: 'chat.send', message: 'show the connection' }));
            }
            if (message.type === 'complete') {
              clearTimeout(timeout);
              ws.close();
              resolve(received);
            }
          });
          ws.on('error', (error) => {
            clearTimeout(timeout);
            reject(error);
          });
        });
        expect(events).toEqual(expect.arrayContaining([
          expect.objectContaining({ type: 'auth_ok' }),
          expect.objectContaining({ type: 'tool_start', toolName: 'get_instance_connection' }),
          expect.objectContaining({ type: 'tool_error', toolName: 'get_instance_connection' }),
          expect.objectContaining({ type: 'complete' }),
        ]));
        expect(decryptedInstanceLookup).not.toHaveBeenCalled();
      } finally {
        metadata.mockRestore();
        createSession.mockRestore();
        addMessage.mockRestore();
        decryptedInstanceLookup.mockRestore();
        if (previousPort === undefined) delete process.env.AGENT_WS_PORT;
        else process.env.AGENT_WS_PORT = previousPort;
        if (previousSecret === undefined) delete process.env.JWT_SECRET_KEY;
        else process.env.JWT_SECRET_KEY = previousSecret;
      }
    }, 10_000);

    it('persists a provider failure as failed and never emits complete over WebSocket', async () => {
      const port = 28994;
      const previousPort = process.env.AGENT_WS_PORT;
      const previousSecret = process.env.JWT_SECRET_KEY;
      process.env.AGENT_WS_PORT = String(port);
      process.env.JWT_SECRET_KEY = 'test-websocket-secret-that-is-long-enough';
      const actor: ActorContext = Object.freeze({
        userId: 74, username: 'ws-failure-user', roles: Object.freeze(['viewer']), permissions: Object.freeze(['chat:view']),
        sessionVersion: 1, instanceScopes: Object.freeze({}), requestId: 'ws-provider-failure-test',
      });
      const metadata = vi.spyOn(chatDatabaseService, 'getSessionMetadata').mockResolvedValue(null);
      vi.spyOn(chatDatabaseService, 'authorizeSession').mockResolvedValue({} as any);
      const createSession = vi.spyOn(chatDatabaseService, 'createSession').mockResolvedValue({ session_id: 'ws-provider-failure-session' } as any);
      const addMessage = vi.spyOn(chatDatabaseService, 'addMessage').mockResolvedValue(1);
      const findByIdempotencyKey = vi.spyOn(agentRunService, 'findByIdempotencyKey').mockResolvedValue(null);
      const claim = vi.spyOn(agentRunService, 'claim').mockResolvedValue({
        created: true,
        run: { id: 'provider-failure-run', actorId: actor.userId, sessionId: 'ws-provider-failure-session', messageId: 'failure-message', idempotencyKey: 'failure-key', state: 'running' },
      });
      const finish = vi.spyOn(agentRunService, 'finish').mockResolvedValue(true);
      const adapter = isolatedAdapter({
        tools: new ToolRegistry(),
        llmProvider: new FailingProvider(),
        actorContextService: {
          authenticateAccessToken: vi.fn().mockResolvedValue(recordVerifiedCredential(actor, 'unit-token', Math.floor(Date.now() / 1000) + 3600)),
          revalidateActor: vi.fn().mockResolvedValue(actor),
        },
      });
      adaptersToCleanup.push(adapter);

      try {
        await adapter.start();
        const events = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
          const received: Array<Record<string, unknown>> = [];
          const ws = new WebSocket(`ws://127.0.0.1:${port}`);
          const timeout = setTimeout(() => {
            ws.close();
            reject(new Error('WebSocket provider failure test timed out'));
          }, 5_000);
          ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: 'failure-token' })));
          ws.on('message', (raw) => {
            const message = JSON.parse(raw.toString()) as Record<string, unknown>;
            received.push(message);
            if (message.type === 'auth_ok') {
              ws.send(JSON.stringify({ type: 'chat.send', message: 'trigger provider failure', messageId: 'failure-message', idempotencyKey: 'failure-key' }));
            }
            if (message.type === 'error') {
              clearTimeout(timeout);
              ws.close();
              resolve(received);
            }
          });
          ws.on('error', (error) => {
            clearTimeout(timeout);
            reject(error);
          });
        });
        expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'error' })]));
        expect(events.some((event) => event.type === 'complete')).toBe(false);
        expect(finish).toHaveBeenCalledWith('provider-failure-run', 'failed', expect.objectContaining({ stopReason: 'error', resolution: expect.objectContaining({ reasonCode: 'PROVIDER_ERROR' }) }));
      } finally {
        metadata.mockRestore();
        createSession.mockRestore();
        addMessage.mockRestore();
        findByIdempotencyKey.mockRestore();
        claim.mockRestore();
        finish.mockRestore();
        if (previousPort === undefined) delete process.env.AGENT_WS_PORT;
        else process.env.AGENT_WS_PORT = previousPort;
        if (previousSecret === undefined) delete process.env.JWT_SECRET_KEY;
        else process.env.JWT_SECRET_KEY = previousSecret;
      }
    }, 10_000);
    it.each(['error', 'timed_out', 'completed'])('discards provisional output before delivering WS terminal %s', async (stopReason) => {
      const port = 28994;
      const previousPort = process.env.AGENT_WS_PORT;
      const previousSecret = process.env.JWT_SECRET_KEY;
      process.env.AGENT_WS_PORT = String(port);
      process.env.JWT_SECRET_KEY = 'test-websocket-secret-that-is-long-enough';
      const actor: ActorContext = Object.freeze({
        userId: 74, username: 'ws-failure-user', roles: Object.freeze(['viewer']), permissions: Object.freeze(['chat:view']),
        sessionVersion: 1, instanceScopes: Object.freeze({}), requestId: 'ws-provider-failure-test',
      });
      const metadata = vi.spyOn(chatDatabaseService, 'getSessionMetadata').mockResolvedValue(null);
      vi.spyOn(chatDatabaseService, 'authorizeSession').mockResolvedValue({} as any);
      const createSession = vi.spyOn(chatDatabaseService, 'createSession').mockResolvedValue({ session_id: 'ws-provider-failure-session' } as any);
      const addMessage = vi.spyOn(chatDatabaseService, 'addMessage').mockResolvedValue(1);
      const findByIdempotencyKey = vi.spyOn(agentRunService, 'findByIdempotencyKey').mockResolvedValue(null);
      const claim = vi.spyOn(agentRunService, 'claim').mockResolvedValue({
        created: true,
        run: { id: 'provider-failure-run', actorId: actor.userId, sessionId: 'ws-provider-failure-session', messageId: 'failure-message', idempotencyKey: 'failure-key', state: 'running' },
      });
      let terminalPersisted = false;
      let markFinishStarted!: () => void;
      const finishStarted = new Promise<void>(resolve => { markFinishStarted = resolve; });
      let releaseFinish!: () => void;
      const finishAllowed = new Promise<void>(resolve => { releaseFinish = resolve; });
      const finish = vi.spyOn(agentRunService, 'finish').mockImplementation(async () => {
        markFinishStarted();
        await finishAllowed;
        terminalPersisted = true;
        return true;
      });
      let persistedAtDelivery = false;
      const complete = vi.spyOn(agentRunService, 'complete').mockImplementation(async (run, event) => ({
        ...run, state: 'completed', result: { event: { ...event, messageSequence: 1 } },
      }));
      const provider = new MockLLMProvider();
      vi.spyOn(provider, 'chatStream').mockImplementation(async (_m, _t, callbacks, options) => {
        await callbacks.onContentDelta('partial answer');
        if (stopReason === 'timed_out') {
          await new Promise<void>(resolve => options?.signal?.addEventListener('abort', () => resolve(), { once: true }));
        }
        if (stopReason !== 'completed') throw new Error('provider interrupted');
        return { content: 'final answer', finishReason: 'stop', toolCalls: [], usage: {}, shouldExecuteTools: false, hasToolCalls: false };
      });
      const adapter = isolatedAdapter({
        tools: new ToolRegistry(),
        llmProvider: provider,
        actorContextService: {
          authenticateAccessToken: vi.fn().mockResolvedValue(recordVerifiedCredential(actor, 'unit-token', Math.floor(Date.now() / 1000) + 3600)),
          revalidateActor: vi.fn().mockResolvedValue(actor),
        },
      });
      const send = vi.spyOn((adapter as any).socketWriter, 'send');
      // Only the timeout scenario gets a short deadline. Preparation latency
      // must not turn the provider-error or successful scenario into a timeout.
      if (stopReason === 'timed_out') {
        (adapter as any).policies.chat = { ...(adapter as any).policies.chat, runTimeoutMs: 100 };
      }
      adaptersToCleanup.push(adapter);

      try {
        await adapter.start();
        const received: Array<Record<string, unknown>> = [];
        const eventsPromise = new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}`);
          const timeout = setTimeout(() => {
            ws.close();
            reject(new Error('WebSocket provider failure test timed out'));
          }, 5_000);
          ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: 'failure-token' })));
          ws.on('message', (raw) => {
            const message = JSON.parse(raw.toString()) as Record<string, unknown>;
            received.push(message);
            if (message.type === 'auth_ok') {
              ws.send(JSON.stringify({ type: 'chat.send', message: 'trigger provider failure', messageId: 'failure-message', idempotencyKey: 'failure-key' }));
            }
            if (message.type === 'error' || message.type === 'complete') {
              persistedAtDelivery = terminalPersisted;
              clearTimeout(timeout);
              ws.close();
              resolve(received);
            }
          });
          ws.on('error', (error) => {
            clearTimeout(timeout);
            reject(error);
          });
        });
        if (stopReason !== 'completed') {
          await Promise.race([finishStarted, eventsPromise]);
          expect(finish).toHaveBeenCalledTimes(1);
          expect(send.mock.calls.map(call => JSON.parse(String(call[1])).type))
            .not.toEqual(expect.arrayContaining([expect.stringMatching(/^(error|complete)$/)]));
          expect(received.some(event => event.type === 'error' || event.type === 'complete')).toBe(false);
          releaseFinish();
        }
        const events = await eventsPromise;
        if (stopReason === 'completed') {
          expect(addMessage).toHaveBeenCalledTimes(1);
          expect(complete).toHaveBeenCalledTimes(1);
          expect(complete).toHaveBeenCalledWith(expect.objectContaining({ id: 'provider-failure-run' }),
            expect.objectContaining({ type: 'complete', finalContent: 'final answer' }));
          expect(finish).not.toHaveBeenCalled();
        } else {
          expect(persistedAtDelivery).toBe(true);
          expect(complete).not.toHaveBeenCalled();
          expect(addMessage).toHaveBeenCalledTimes(1);
          expect(JSON.stringify(addMessage.mock.calls)).not.toContain('partial answer');
          expect(finish).toHaveBeenCalledWith('provider-failure-run', stopReason === 'error' ? 'failed' : stopReason, expect.objectContaining({ stopReason, resolution: expect.objectContaining({ reasonCode: stopReason === 'timed_out' ? 'RUN_DEADLINE' : 'PROVIDER_ERROR' }) }));
        }
        expect(events.at(-1)).toMatchObject({ type: stopReason === 'completed' ? 'complete' : 'error', stopReason });
        if (stopReason === 'completed') expect(events.at(-1)?.messageSequence).toBe(1);
      } finally {
        releaseFinish();
        metadata.mockRestore();
        createSession.mockRestore();
        addMessage.mockRestore();
        findByIdempotencyKey.mockRestore();
        claim.mockRestore();
        finish.mockRestore();
        complete.mockRestore();
        if (previousPort === undefined) delete process.env.AGENT_WS_PORT;
        else process.env.AGENT_WS_PORT = previousPort;
        if (previousSecret === undefined) delete process.env.JWT_SECRET_KEY;
        else process.env.JWT_SECRET_KEY = previousSecret;
      }
    }, 10_000);
  });

  describe('chat()', () => {
    it('awaits slow async consumers and delivers ordered metadata before the sole terminal', async () => {
      const adapter = isolatedAdapter({ tools: new ToolRegistry(), llmProvider: new ThinkingStreamingProvider() });
      adaptersToCleanup.push(adapter);
      const events: ChatEvent[] = [];
      await adapter.chat('async-consumer', 'Hello', async event => {
        await new Promise<void>(r => setTimeout(r, 2)); events.push(event);
      });
      expect(events.map(e => e.sequence)).toEqual(events.map((_, i) => i + 1));
      expect(events.every(e => e.attempt === 1)).toBe(true);
      expect(events.filter(e => e.type !== 'message_parts').map(e => e.type)).toEqual(['thinking_delta', 'thinking_delta', 'thinking_end', 'text_delta', 'complete']);
    });

    it('consumer rejection cancels the reader and produces a precise failed outcome without completion', async () => {
      const adapter = isolatedAdapter({ tools: new ToolRegistry(), llmProvider: new MockLLMProvider() });
      adaptersToCleanup.push(adapter);
      const events: ChatEvent[] = [];
      const result = await adapter.chat('reject-consumer', 'Hello', async event => {
        events.push(event); if (event.type === 'text_delta') throw new Error('writer rejected');
      });
      expect(result.stopReason).toBe('error');
      expect(result.resolution?.reasonCode).toBe('STREAM_CONSUMER_FAILED');
      expect(events.filter(e => e.type === 'error')).toHaveLength(1);
      expect(events.some(e => e.type === 'complete')).toBe(false);
    });

    it('terminal consumer rejection remains observable and is never retried as another terminal', async () => {
      const adapter = isolatedAdapter({ tools: new ToolRegistry(), llmProvider: new MockLLMProvider() });
      adaptersToCleanup.push(adapter);
      let terminals = 0;
      await expect(adapter.chat('reject-terminal', 'Hello', async event => {
        if (event.type === 'complete') { terminals++; throw new Error('terminal rejected'); }
      })).rejects.toThrow('terminal rejected');
      expect(terminals).toBe(1);
    });
    it('discards provisional streaming output on cancellation and awaits the terminal consumer', async () => {
      const controller = new AbortController();
      const provider = new MockLLMProvider();
      vi.spyOn(provider, 'chatStream').mockImplementation(async (_m, _t, callbacks) => {
        await callbacks.onContentDelta('partial answer');
        controller.abort();
        throw new Error('aborted');
      });
      const adapter = isolatedAdapter({ tools: new ToolRegistry(), llmProvider: provider });
      adaptersToCleanup.push(adapter);
      let persisted = false;
      const events: ChatEvent[] = [];
      const result = await adapter.chat('partial-cancel', 'hello', async event => {
        events.push(event);
        if (event.type === 'cancelled') {
          await new Promise(resolve => setTimeout(resolve, 10));
          persisted = true;
        }
      }, undefined, controller.signal);
      expect(result).toMatchObject({ finalContent: '', stopReason: 'cancelled' });
      expect(events.at(-1)).toMatchObject({ type: 'cancelled', finalContent: '', stopReason: 'cancelled' });
      expect(persisted).toBe(true);
    });

    it('should produce events including at least one event', async () => {
      const adapter = createMockAdapter();
      const events: ChatEvent[] = [];

      const result = await adapter.chat('test-session-chat', 'Hello', (e) => events.push(e));

      expect(events.length).toBeGreaterThanOrEqual(1);
      expect(result.finalContent).toBeTruthy();
      expect(result.usage).toBeDefined();
    });

    it('should emit a complete event at the end', async () => {
      const adapter = createMockAdapter();
      const events: ChatEvent[] = [];

      await adapter.chat('test-session-complete', 'Hello', (e) => events.push(e));

      const lastEvent = events[events.length - 1];
      expect(lastEvent.type).toBe('complete');
      if (lastEvent.type === 'complete') {
        expect(lastEvent.finalContent).toBeDefined();
      }
    });

    it('should return ChatResult with usage stats', async () => {
      const adapter = createMockAdapter();
      const events: ChatEvent[] = [];

      const result = await adapter.chat('test-session-usage', 'Analyze', (e) => events.push(e));

      expect(result.finalContent).toBeTruthy();
      expect(result.usage).toBeDefined();
      expect(result.usage!.prompt_tokens).toBeGreaterThan(0);
    });

    it('keeps thinking events separate from the visible answer stream', async () => {
      const adapter = isolatedAdapter({
        tools: new ToolRegistry(),
        llmProvider: new ThinkingStreamingProvider(),
      });
      const events: ChatEvent[] = [];

      await adapter.chat('test-session-thinking', 'Hello', (event) => events.push(event));

      expect(events.filter(event => event.type !== 'message_parts').map((event) => event.type)).toEqual([
        'thinking_delta', 'thinking_delta', 'thinking_end', 'text_delta', 'complete',
      ]);
      expect(events.find((event) => event.type === 'text_delta')).toMatchObject({ delta: 'final answer' });
      expect(events.filter((event) => event.type === 'thinking_delta').map(({ type, delta }) => ({ type, delta }))).toEqual([
        { type: 'thinking_delta', delta: 'first reason' },
        { type: 'thinking_delta', delta: ' second reason' },
      ]);
    });

    it('passes the current user message to the model only once', async () => {
      const provider = new CapturingMessagesProvider();
      const adapter = isolatedAdapter({
        tools: new ToolRegistry(),
        llmProvider: provider,
      });
      adaptersToCleanup.push(adapter);

      const question = `single-context-${Date.now()}-${Math.random()}`;
      await adapter.chat(`test-session-${question}`, question, () => {});

      const userMessages = provider.seenMessages.filter((message) => message.role === 'user' && message.source !== 'runtime');
      expect(userMessages).toHaveLength(1);
      expect(userMessages[0]?.content).toBe(question);
      expect(provider.seenMessages.filter(message => message.source === 'runtime' && String(message.content).startsWith('Current Time:'))).toHaveLength(1);
    });

    it('binds an authenticated actor to a dangerous tool call and denies the handler', async () => {
      const metadata = vi.spyOn(chatDatabaseService, 'getSessionMetadata').mockResolvedValue(null);
      vi.spyOn(chatDatabaseService, 'authorizeSession').mockResolvedValue({} as any);
      const handler = vi.fn().mockResolvedValue({ success: true, data: 'must not execute' });
      const dangerousTool: AnyAgentTool = {
        name: 'dangerous_tool',
        description: 'owner-only mutation',
        parameters: { type: 'object', properties: {} },
        ownerOnly: true,
        requiresApproval: true,
        handler,
      };
      const viewer: ActorContext = Object.freeze({
        userId: 71,
        username: 'viewer',
        roles: Object.freeze(['viewer']),
        permissions: Object.freeze(['chat:view']),
        sessionVersion: 1,
        instanceScopes: Object.freeze({}),
        requestId: 'adapter-policy-test',
      });
      const adapter = isolatedAdapter({
        tools: new ToolRegistry(),
        toolsForActor: (actor) => {
          const registry = new ToolRegistry();
          registry.register({
            name: dangerousTool.name,
            description: dangerousTool.description,
            parameters: dangerousTool.parameters as ToolSchema['parameters'],
            readOnly: false,
            concurrencySafe: false,
            exclusive: false,
            execute: async (params) => {
              const { decision, result } = await executeToolWithPolicy(actor, dangerousTool, params);
              return { ...result, policyDecision: decision };
            },
          });
          return registry;
        },
        llmProvider: new ToolCallingProvider(),
      });
      adaptersToCleanup.push(adapter);
      const events: ChatEvent[] = [];

      try {
        vi.spyOn(chatDatabaseService, 'addMessage').mockResolvedValue(1);
        await adapter.chat('adapter-policy-session', 'run the dangerous tool', (event) => events.push(event), recordVerifiedCredential(viewer, 'unit-token', Math.floor(Date.now() / 1000) + 3600));
        expect(handler).not.toHaveBeenCalled();
        expect(events.some((event) => event.type === 'tool_error')).toBe(true);
      } finally {
        metadata.mockRestore();
      }
    });

    it('denies a viewer in the real production catalog before the connection tool handler runs', async () => {
      const metadata = vi.spyOn(chatDatabaseService, 'getSessionMetadata').mockResolvedValue(null);
      vi.spyOn(chatDatabaseService, 'authorizeSession').mockResolvedValue({} as any);
      const viewer: ActorContext = Object.freeze({
        userId: 72,
        username: 'catalog-viewer',
        roles: Object.freeze(['viewer']),
        permissions: Object.freeze(['chat:view']),
        sessionVersion: 1,
        instanceScopes: Object.freeze({}),
        requestId: 'catalog-policy-test',
      });
      const platformTools = await loadPlatformTools();
      expect(platformTools.has('get_instance_connection')).toBe(true);
      const actorTools = createActorBoundToolRegistry(viewer);
      const protectedTool = actorTools.get('get_instance_connection');
      expect(protectedTool).toBeUndefined();
      const adapter = isolatedAdapter({
        tools: platformTools,
        toolsForActor: () => actorTools,
        llmProvider: new CatalogToolCallingProvider('get_instance_connection', { instance_id: 999_999 }),
      });
      adaptersToCleanup.push(adapter);
      const events: ChatEvent[] = [];

      try {
        vi.spyOn(chatDatabaseService, 'addMessage').mockResolvedValue(1);
        await adapter.chat('catalog-policy-session', 'show the connection', (event) => events.push(event), recordVerifiedCredential(viewer, 'unit-token', Math.floor(Date.now() / 1000) + 3600));
        const result = events.find((event) => event.type === 'tool_error');
        expect(result).toMatchObject({
          toolName: 'get_instance_connection',
          error: expect.any(String),
        });
      } finally {
        metadata.mockRestore();
      }
    });
  });

  describe('invoke()', () => {
    it('isolates concurrent scene providers and resolves chat configuration for each turn', async () => {
      const sql = new MockLLMProvider();
      const fault = new MockLLMProvider();
      const chat = new MockLLMProvider();
      vi.spyOn(sql, 'getDefaultModel').mockReturnValue('sql-model');
      vi.spyOn(fault, 'getDefaultModel').mockReturnValue('fault-model');
      vi.spyOn(chat, 'getDefaultModel').mockReturnValue('chat-model');
      const sqlCall = vi.spyOn(sql, 'chat');
      const faultCall = vi.spyOn(fault, 'chat');
      const chatCall = vi.spyOn(chat, 'chatStream');
      const resolve = vi.fn(async (purpose?: string) => purpose === 'sql_analysis' ? sql : purpose === 'fault_diagnosis' ? fault : chat);
      const adapter = isolatedAdapter({ tools: new ToolRegistry(), llmProvider: new FailingProvider(), providerForPurpose: resolve });
      try {
        const results = await Promise.all([
          adapter.invoke('scene-sql', 'SQL', undefined, { purpose: 'sql_analysis' }),
          adapter.invoke('scene-fault', 'Fault', undefined, { purpose: 'fault_diagnosis' }),
          adapter.chat('scene-chat', 'Hello', () => {}),
        ]);
        expect(results.every(r => r.stopReason === 'completed')).toBe(true);
        expect(sqlCall.mock.calls[0][2]?.model).toBe('sql-model');
        expect(faultCall.mock.calls[0][2]?.model).toBe('fault-model');
        expect(chatCall.mock.calls[0][3]?.model).toBe('chat-model');
        await adapter.chat('scene-chat', 'Again', () => {});
        expect(resolve.mock.calls.filter(([purpose]) => purpose === 'chat')).toHaveLength(2);
      } finally { await adapter.dispose(); }
    });

    it.each(['cancel', 'deadline'])('aborts a non-cooperative background provider on %s', async mode => {
      vi.useFakeTimers();
      vi.stubEnv('AGENT_RUN_TIMEOUT_MS', '5000');
      let observed: AbortSignal | undefined;
      let started!: () => void;
      const ready = new Promise<void>(resolve => { started = resolve; });
      const pendingCall = (_m: Message[], _t: ToolSchema[], options?: LLMCallOptions): Promise<LLMResponse> => {
        observed = options?.signal; started(); return new Promise(() => {});
      };
      const adapter = isolatedAdapter({ tools: new ToolRegistry(), llmProvider: {
        getDefaultModel: () => 'test', chat: pendingCall,
        chatStream: (m, t, _callbacks, options) => pendingCall(m, t, options),
      } });
      const controller = new AbortController();
      try {
        const pending = adapter.invoke('lifecycle-' + mode, 'Analyze', undefined, { signal: controller.signal });
        await ready;
        if (mode === 'cancel') controller.abort(new Error('operator cancelled'));
        else await vi.advanceTimersByTimeAsync(5001);
        expect(await pending).toMatchObject({ stopReason: mode === 'cancel' ? 'cancelled' : 'timed_out', error: mode === 'cancel' ? 'operator cancelled' : 'ANALYSIS_TIMED_OUT' });
        expect(observed?.aborted).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
      } finally { vi.useRealTimers(); vi.unstubAllEnvs(); }
    });

    it('should return InvokeResult with content', async () => {
      const adapter = createMockAdapter();

      const result = await adapter.invoke('test-session-invoke', 'Analyze this alert');

      expect(result.content).toBeTruthy();
      expect(typeof result.content).toBe('string');
      expect(result.usage).toBeDefined();
    });

    it('should accept optional systemPrompt', async () => {
      const adapter = createMockAdapter();

      const result = await adapter.invoke(
        'test-session-custom-prompt',
        'Analyze',
        'Custom system prompt for analysis',
      );

      expect(result.content).toBeTruthy();
    });

    it('retains the concrete provider error for failed background invokes', async () => {
      const adapter = isolatedAdapter({
        tools: new ToolRegistry(),
        llmProvider: new FailingProvider(),
      });

      const result = await adapter.invoke('test-session-provider-failure', 'Analyze');

      expect(result).toMatchObject({
        stopReason: 'error',
        error: 'Provider failed',
      });
    });

    it('exposes no tools to an unbound background invoke', async () => {
      const provider = new CapturingInvokeProvider();
      const adapter = isolatedAdapter({ tools: new ToolRegistry(), llmProvider: provider });

      await adapter.invoke('test-session-analysis-completion', 'Analyze');

      expect(provider.seenTools).toEqual([]);
    });

    it('exposes only a record-bound completion tool to an analysis invoke', async () => {
      const provider = new CapturingInvokeProvider();
      const adapter = isolatedAdapter({ tools: new ToolRegistry(), llmProvider: provider });

      await adapter.invoke('test-session-analysis-completion', 'Analyze', undefined, { analysisId: 42 });

      expect(provider.seenTools.map((tool) => tool.name)).toEqual(['slide_complete_analysis']);
    });

    it('rejects a model-supplied analysis id that differs from the bound record', async () => {
      const handler = vi.spyOn(completeAnalysisTool, 'handler').mockResolvedValue({ success: true });
      const adapter = isolatedAdapter({
        tools: new ToolRegistry(),
        llmProvider: new AnalysisCompletionProvider(99),
      });

      try {
        await adapter.invoke('test-session-analysis-mismatch', 'Analyze', undefined, { analysisId: 42 });

        expect(handler).not.toHaveBeenCalled();
      } finally {
        handler.mockRestore();
      }
    });

    it('forces a valid completion call onto the bound analysis record', async () => {
      const handler = vi.spyOn(completeAnalysisTool, 'handler').mockResolvedValue({
        success: true,
        data: { saved: true, analysisId: 42 },
      });
      const adapter = isolatedAdapter({
        tools: new ToolRegistry(),
        llmProvider: new AnalysisCompletionProvider(42),
      });

      try {
        await adapter.invoke('test-session-analysis-bound', 'Analyze', undefined, { analysisId: 42 });

        expect(handler).toHaveBeenCalledTimes(1);
        expect(handler).toHaveBeenCalledWith(expect.objectContaining({ analysisId: 42 }));
      } finally {
        handler.mockRestore();
      }
    });
    it('uses the trusted durable completion callback and checks authority at the actual provider boundary', async () => {
      const generic = vi.spyOn(completeAnalysisTool, 'handler');
      const completed = vi.fn(async () => ({ success: true }));
      const before = vi.fn(async () => {});
      const adapter = isolatedAdapter({ tools: new ToolRegistry(), llmProvider: new AnalysisCompletionProvider(42) });
      try {
        await adapter.invoke('test-durable-analysis', 'Analyze', undefined, { analysisId: 42, beforeProviderRequest: before, completeAnalysis: completed, runtimeRunId: '22222222-2222-4222-8222-222222222222' });
        expect(before).toHaveBeenCalled(); expect(completed).toHaveBeenCalledOnce(); expect(generic).not.toHaveBeenCalled();
      } finally { generic.mockRestore(); }
    });
  });

  describe('background tool registries', () => {
    it('keeps the raw platform registry non-executable without an ActorContext', async () => {
      const registry = await loadPlatformTools();
      const result = await registry.execute('list_database_instances', {});
      expect(result).toContain('ACTOR_CONTEXT_REQUIRED');
      expect(registry.toolNames).not.toContain('slide_complete_analysis');
      expect(registry.toolNames).not.toContain('spawn_subagent');
      expect(registry.toolNames).toContain('slide_add_network_device');
    });

    it('gives Cron only read tools and its internal completion tool', async () => {
      const actor = { userId: 7, username: 'cron-owner', roles: ['operator'], permissions: ['instance:view', 'metric:view', 'alert:view'],
        instanceScopes: { 1: 'read-only' }, sessionVersion: 1, requestId: 'cron-fixture' } as ActorContext;
      const registry = await createCronToolRegistry({ actor, refreshActor: async () => actor });
      expect(registry.toolNames).toContain('slide_complete_cron');
      expect(registry.toolNames).toContain('list_database_instances');
      expect(registry.toolNames).not.toContain('slide_add_database');
      expect(registry.toolNames).not.toContain('slide_add_network_device');
      expect(registry.toolNames).not.toContain('slide_update_db_config');
      expect(registry.toolNames).not.toContain('get_instance_connection');
      expect(registry.toolNames).not.toContain('spawn_subagent');
      expect(registry.toolNames).not.toContain('execute_code');
    });
  });

  describe('listTools()', () => {
    it('should return registered tools', () => {
      const adapter = createMockAdapter();
      const tools = adapter.listTools();

      expect(Array.isArray(tools)).toBe(true);
      const names = tools.map((t) => t.name);
      expect(names).toContain('test_tool');
    });

    it('should return ToolSchema[] with correct structure', () => {
      const adapter = createMockAdapter();
      const tools = adapter.listTools();

      for (const tool of tools) {
        expect(tool.name).toBeDefined();
        expect(tool.description).toBeDefined();
        expect(tool.parameters.type).toBe('object');
        expect(tool.parameters.properties).toBeDefined();
      }
    });
  });

  describe('capabilities()', () => {
    it('should return expected AgentCapabilities shape', () => {
      const adapter = createMockAdapter();
      const caps = adapter.capabilities();

      expect(caps.streaming).toBe(true);
      expect(caps.toolCalling).toBe(true);
      expect(caps.maxContextTokens).toBe(200_000);
      expect(caps.supportsCustomSystemPrompt).toBe(true);
      expect(caps.features.files.state).toBe('unsupported');
      expect(caps.features.sessions.state).toBe('supported');
    });
  });
});

it('restores checkpoint evidence before context build and keeps recovery counters', async () => {
  const provider = new CapturingMessagesProvider();
  const adapter = isolatedAdapter({ tools: new ToolRegistry(), llmProvider: provider });
  adaptersToCleanup.push(adapter);
  const session = (adapter as any).sessionManager.getOrCreate('restore-before-context');
  session.metadata.runtime_checkpoint = { assistantMessage: { role: 'assistant', content: 'restored evidence' }, completedToolResults: [], pendingToolCalls: [],
    runtime_state_v1: { schemaVersion: 1, modelSteps: 2, providerAttempts: 2, toolCalls: 0, total: 2,
      counts: { empty: 2, repetition: 0, continuation: 0, stream: 0, context: 0 }, unknownRequests: 0, reservedTokens: 0, usage: {} } };
  const save = vi.spyOn((adapter as any).sessionManager, 'save').mockResolvedValue(undefined);
  await adapter.chat('restore-before-context', 'continue', () => {});
  expect(provider.seenMessages.some(m => m.content === 'restored evidence')).toBe(true);
  expect(save).toHaveBeenCalled();
  expect(session.metadata.runtime_checkpoint).toBeUndefined();
});

it('keeps the session locked after cancellation until a noncooperative provider actually settles', async () => {
  const provider = new MockLLMProvider();
  let finish!: (r: LLMResponse) => void;
  let started!: () => void;
  const ready = new Promise<void>(r => { started = r; });
  const chatStream = vi.spyOn(provider, 'chatStream').mockImplementationOnce(async () => { started(); return new Promise(r => { finish = r; }); });
  const adapter = isolatedAdapter({ tools: new ToolRegistry(), llmProvider: provider });
  adaptersToCleanup.push(adapter);
  vi.spyOn((adapter as any).sessionManager, 'save').mockResolvedValue(undefined);
  const controller = new AbortController();
  const first = adapter.chat('pending-provider', 'one', () => {}, undefined, controller.signal);
  await ready; controller.abort(); expect((await first).stopReason).toBe('cancelled');
  const second = adapter.chat('pending-provider', 'two', () => {});
  await Promise.resolve(); expect(chatStream).toHaveBeenCalledTimes(1);
  finish(await provider.chat([], [])); await second;
  expect(chatStream).toHaveBeenCalledTimes(2);
});

it('releases completed one-shot background analysis session snapshots immediately while retaining checkpointed runs (Round-8 P1-2)', async () => {
  const adapter = isolatedAdapter({ tools: new ToolRegistry(), llmProvider: new MockLLMProvider() });
  adaptersToCleanup.push(adapter);
  const manager = (adapter as any).sessionManager;

  const completedKey = 'sql-audit-round8-completed';
  const completed = await adapter.invoke(completedKey, 'audit SELECT 1', undefined, { purpose: 'sql_audit', analysisId: 9001 });
  expect(completed.stopReason).toBe('completed');
  expect(manager.exportSnapshot(completedKey)).toBeNull();

  // Interactive/non-oneshot sessions remain retained in memory
  const interactiveKey = 'interactive-round8-retained';
  await adapter.chat(interactiveKey, 'hello', () => {});
  expect(manager.exportSnapshot(interactiveKey)).not.toBeNull();
});
