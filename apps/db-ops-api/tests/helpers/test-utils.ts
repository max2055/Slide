import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import type { LLMProvider, LLMResponse, LLMCallOptions, StreamCallbacks, Message, ToolSchema } from '@slide/agent-core';
import type { WebSocket } from 'ws';

export function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export function createMockReply() {
  return { code: vi.fn().mockReturnThis(), header: vi.fn().mockReturnThis(), send: vi.fn() };
}

export function createTempDirTracker(prefix = 'slide-test-') {
  const dirs: string[] = [];
  return {
    make: () => { const dir = mkdtempSync(join(tmpdir(), prefix)); dirs.push(dir); return dir; },
    cleanup: () => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); },
  };
}

export function waitForWsMessage(ws: WebSocket, timeoutMs = 2_000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('websocket message timeout')), timeoutMs);
    ws.once('message', (raw) => { clearTimeout(timer); resolve(JSON.parse(raw.toString())); });
  });
}

export function waitForWsMessages(ws: WebSocket, count: number, timeoutMs = 2_000): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve, reject) => {
    const messages: Array<Record<string, unknown>> = [];
    const onMessage = (raw: WebSocket.RawData) => {
      messages.push(JSON.parse(raw.toString()));
      if (messages.length === count) { clearTimeout(timer); ws.off('message', onMessage); resolve(messages); }
    };
    const timer = setTimeout(() => { ws.off('message', onMessage); reject(new Error('websocket messages timeout')); }, timeoutMs);
    ws.on('message', onMessage);
  });
}

export function waitForWsClose(ws: WebSocket, timeoutMs = 2_000): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('websocket close timeout')), timeoutMs);
    ws.once('close', (code) => { clearTimeout(timer); resolve(code); });
  });
}

export function createMockLlmProvider(overrides: Partial<LLMProvider> & { defaultModel?: string; content?: string; streamContent?: string } = {}): LLMProvider {
  const defaultModel = overrides.defaultModel ?? 'mock-model';
  const content = overrides.content ?? 'Mock response content.';
  const streamContent = overrides.streamContent ?? 'Mock streaming response.';
  const baseResponse = (text: string): LLMResponse => ({
    content: text, finishReason: 'stop', toolCalls: [],
    usage: { prompt_tokens: 10, completion_tokens: 5 }, shouldExecuteTools: false, hasToolCalls: false,
  });
  return {
    getDefaultModel: () => defaultModel,
    getModelCapabilities: (model = defaultModel) => ({
      model, contextWindowTokens: 200_000, preferredOutputTokens: 4096, source: 'configuration', version: 'test-fixture/v1',
    }),
    chat: async (_m: Message[], _t: ToolSchema[], _o?: LLMCallOptions) => baseResponse(content),
    chatStream: async (_m: Message[], _t: ToolSchema[], cb: StreamCallbacks, _o?: LLMCallOptions) => {
      await cb.onContentDelta(streamContent);
      return baseResponse(streamContent);
    },
    ...overrides,
  };
}
