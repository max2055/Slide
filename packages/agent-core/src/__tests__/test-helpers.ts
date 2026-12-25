import { NoopHook } from '../runner.js';
import { ToolRegistry } from '../tool-registry.js';
import type { AgentRunSpec, LLMCallOptions, LLMProvider, LLMResponse, Message, StreamCallbacks, Tool, ToolSchema } from '../types.js';

export const FIXTURE_OPENAI_AUTH = { ['api' + 'Key']: 'fixture' } as { apiKey: string };

export const SUMMARY_OK = {
  goal: ['inspect'], constraints: ['read only'], done: [], pending: ['check'], evidence: [], uncertain: [],
};

export function makeReply(content: string | null = 'Complete.', overrides: Partial<LLMResponse> = {}): LLMResponse {
  return {
    content, finishReason: 'stop', toolCalls: [], usage: {}, shouldExecuteTools: false, hasToolCalls: false,
    ...overrides,
  };
}

export function makeToolReply(
  toolCalls: LLMResponse['toolCalls'],
  overrides: Partial<LLMResponse> = {},
): LLMResponse {
  return makeReply(null, { finishReason: 'tool_calls', toolCalls, hasToolCalls: true, shouldExecuteTools: true, ...overrides });
}

export function makeProvider(
  handlers: {
    model?: string;
    chat?: LLMProvider['chat'];
    chatStream?: LLMProvider['chatStream'];
    countPromptTokens?: LLMProvider['countPromptTokens'];
    projectMessages?: LLMProvider['projectMessages'];
  } = {},
): LLMProvider {
  const model = handlers.model ?? 'test';
  const chat: LLMProvider['chat'] = handlers.chat ?? (async () => makeReply());
  const chatStream: LLMProvider['chatStream'] = handlers.chatStream ?? (async (m, t, _cb, o) => chat(m, t, o));
  return {
    getDefaultModel: () => model, chat, chatStream,
    ...(handlers.countPromptTokens ? { countPromptTokens: handlers.countPromptTokens } : {}),
    ...(handlers.projectMessages ? { projectMessages: handlers.projectMessages } : {}),
  };
}

export function makeTool(
  name: string,
  execute: Tool['execute'] = async () => 'ok',
  overrides: Partial<Tool> = {},
): Tool {
  return {
    name, description: name, parameters: { type: 'object', properties: {} },
    readOnly: true, concurrencySafe: true, exclusive: false, execute, ...overrides,
  };
}

export function makeRunSpec(overrides: Partial<AgentRunSpec> = {}): AgentRunSpec {
  return {
    initialMessages: [{ role: 'user', content: 'go' }],
    tools: new ToolRegistry(),
    model: 'test',
    maxIterations: 10,
    maxToolResultChars: 1000,
    hook: new NoopHook(),
    ...overrides,
  };
}

export class StreamingHook extends NoopHook {
  constructor(private readonly streaming = true) { super(); }
  wantsStreaming(): boolean { return this.streaming; }
}

export function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export type StreamCallHandler = (
  messages: Message[], tools: ToolSchema[], callbacks: StreamCallbacks, options?: LLMCallOptions,
) => Promise<LLMResponse>;
