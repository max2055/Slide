import { describe, expect, it } from 'vitest';
import type { ToolSchema } from '@slide/agent-core';
import type { AgentCapabilities, ChatEvent, ChatResult, IAgentEngine, InvokeResult } from '../types.js';

const unsupportedFeatures = {
  sessions: { state: 'unsupported' as const }, files: { state: 'unsupported' as const }, tools: { state: 'unsupported' as const },
  skills: { state: 'unsupported' as const }, cron: { state: 'unsupported' as const }, modelSelection: { state: 'unsupported' as const },
  fallback: { state: 'unsupported' as const }, reload: { state: 'unsupported' as const }, edit: { state: 'unsupported' as const },
};

class MockAdapter implements IAgentEngine {
  started = false;
  async start() { this.started = true; }
  async chat(_s: string, _m: string, onEvent: (e: ChatEvent) => void): Promise<ChatResult> {
    onEvent({ type: 'text_delta', delta: 'Hello, I am a mock assistant.' });
    onEvent({ type: 'complete', finalContent: 'Hello, I am a mock assistant.' });
    return { finalContent: 'Hello, I am a mock assistant.', usage: { prompt_tokens: 10, completion_tokens: 5 } };
  }
  async invoke(_s: string, _m: string, _sys?: string): Promise<InvokeResult> {
    return { content: 'Mock analysis complete.', usage: { prompt_tokens: 8, completion_tokens: 4 } };
  }
  listTools(): ToolSchema[] {
    return [{ name: 'mock_tool', description: 'A mock tool for testing', parameters: { type: 'object', properties: { input: { type: 'string', description: 'Input parameter' } }, required: ['input'] } }];
  }
  capabilities(): AgentCapabilities {
    return { streaming: true, toolCalling: true, maxContextTokens: 200000, supportsCustomSystemPrompt: true, features: { ...unsupportedFeatures, sessions: { state: 'supported' } } };
  }
}

describe('IAgentEngine', () => {
  it('complies with interface methods, idempotent start, schemas, capabilities, chat/invoke, empty adapter, and 6 ChatEvent variants', async () => {
    const adapter = new MockAdapter();
    const engine: IAgentEngine = adapter;
    expect(engine).toBeDefined();
    await expect(adapter.start()).resolves.toBeUndefined();
    await adapter.start();
    expect(adapter.started).toBe(true);

    expect(adapter.listTools()).toEqual([{ name: 'mock_tool', description: 'A mock tool for testing', parameters: { type: 'object', properties: { input: expect.any(Object) }, required: ['input'] } }]);
    expect(adapter.capabilities()).toMatchObject({ streaming: true, toolCalling: true, maxContextTokens: 200000, supportsCustomSystemPrompt: true });

    const events: ChatEvent[] = [];
    const chatRes = await adapter.chat('test-session', 'Hello', e => events.push(e));
    expect(events.at(-1)).toEqual({ type: 'complete', finalContent: 'Hello, I am a mock assistant.' });
    expect(chatRes).toMatchObject({ finalContent: 'Hello, I am a mock assistant.', usage: { prompt_tokens: 10, completion_tokens: 5 } });

    expect(await adapter.invoke('test-session', 'Analyze this')).toMatchObject({ content: 'Mock analysis complete.', usage: { prompt_tokens: 8 } });
    expect((await adapter.invoke('test-session', 'Analyze', 'Custom prompt')).content).toBeTruthy();

    const empty: IAgentEngine = {
      start: async () => {}, chat: async () => ({ finalContent: null }), invoke: async () => ({ content: null }),
      listTools: () => [], capabilities: () => ({ streaming: false, toolCalling: false, maxContextTokens: 0, supportsCustomSystemPrompt: false, features: unsupportedFeatures }),
    };
    expect(empty.listTools()).toHaveLength(0);

    const allVariants: ChatEvent[] = [
      { type: 'text_delta', delta: 'hello' }, { type: 'tool_start', toolName: 'mock', args: {} },
      { type: 'tool_result', toolName: 'mock', result: 'ok' }, { type: 'tool_error', toolName: 'mock', error: 'failed' },
      { type: 'complete', finalContent: 'done' }, { type: 'error', error: 'something went wrong' },
    ];
    expect(allVariants.map(e => e.type)).toEqual(['text_delta', 'tool_start', 'tool_result', 'tool_error', 'complete', 'error']);
  });
});
