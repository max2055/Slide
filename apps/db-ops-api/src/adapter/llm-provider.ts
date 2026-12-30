import Anthropic from '@anthropic-ai/sdk';
import { isDisableReasoningLevel, normalizeProviderError, projectProviderMessages, hasMessageAttachments } from '@slide/agent-core';
import type { LLMProvider, Message, ToolSchema, LLMResponse, LLMCallOptions, StreamCallbacks, ModelCapabilities } from '@slide/agent-core';
import type { ToolResultBlockParam, ToolUseBlock, Tool as AnthropicTool } from '@anthropic-ai/sdk/resources/messages';

const MIN_ANTHROPIC_THINKING_BUDGET = 1024;
const THINKING_BUDGETS: Record<string, number> = { minimal: 1024, low: 2048, medium: 4096, high: 8192, max: 16384 };

function parseAnthropicToolInput(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    return { _malformed_arguments_excerpt: raw.trim().slice(0, 200) };
  } catch {
    return { _malformed_arguments_excerpt: raw.trim().slice(0, 200) };
  }
}

function isCacheControlRejectedError(err: unknown): boolean {
  const status = Number((err as { status?: unknown })?.status);
  if (status !== 400 && status !== 422) return false;
  const msg = String((err as { message?: unknown; error?: { message?: unknown } })?.message ?? (err as { error?: { message?: unknown } })?.error?.message ?? err ?? '').toLowerCase();
  return msg.includes('cache_control') && (msg.includes('unknown') || msg.includes('unrecognized') || msg.includes('unsupported') || msg.includes('not supported') || msg.includes('invalid') || msg.includes('extra') || msg.includes('not permitted') || msg.includes('not allowed'));
}

function stripAnthropicCacheControl<T extends Record<string, unknown>>(params: T): T {
  const cloned = structuredClone(params) as Record<string, unknown>;
  if (Array.isArray(cloned.system)) {
    cloned.system = cloned.system.map((b: any) => {
      if (b && typeof b === 'object' && 'cache_control' in b) { const { cache_control: _c, ...rest } = b; return rest; }
      return b;
    });
  }
  if (Array.isArray(cloned.tools)) {
    cloned.tools = cloned.tools.map((t: any) => {
      if (t && typeof t === 'object' && 'cache_control' in t) { const { cache_control: _c, ...rest } = t; return rest; }
      return t;
    });
  }
  if (Array.isArray(cloned.messages)) {
    cloned.messages = cloned.messages.map((m: any) => {
      if (m && Array.isArray(m.content)) {
        return {
          ...m,
          content: m.content.map((b: any) => {
            if (b && typeof b === 'object' && 'cache_control' in b) { const { cache_control: _c, ...rest } = b; return rest; }
            return b;
          }),
        };
      }
      return m;
    });
  }
  return cloned as T;
}

function attachMessageCacheControl(messages: Anthropic.MessageParam[], index: number): Anthropic.MessageParam[] {
  if (index < 0 || index >= messages.length) return messages;
  const next = messages.slice();
  const target = next[index];
  if (typeof target.content === 'string') {
    if (!target.content) return messages;
    next[index] = { ...target, content: [{ type: 'text', text: target.content, cache_control: { type: 'ephemeral' } } as any] };
    return next;
  }
  if (Array.isArray(target.content) && target.content.length > 0) {
    const blocks = target.content.slice();
    const lastIdx = blocks.length - 1;
    const lastBlock = blocks[lastIdx] as any;
    if (lastBlock && typeof lastBlock === 'object' && lastBlock.type !== 'thinking' && lastBlock.type !== 'redacted_thinking') {
      blocks[lastIdx] = { ...lastBlock, cache_control: { type: 'ephemeral' } };
      next[index] = { ...target, content: blocks };
    }
  }
  return next;
}

function toAnthropicMessages(messages: Message[]): Anthropic.MessageParam[] {
  const out: Anthropic.MessageParam[] = [];
  for (const msg of messages) {
    if (msg.role === 'system') continue;
    const content = typeof msg.content === 'string'
      ? msg.content
      : msg.content?.map(b => (b.type === 'text' ? b.text : '')).join(' ') ?? '';
    if (msg.role === 'tool') {
      if (typeof msg.tool_call_id !== 'string' || !msg.tool_call_id.trim()) {
        throw new Error('ANTHROPIC_TOOL_RESULT_ID_REQUIRED: tool message requires a non-empty tool_call_id');
      }
      const block: ToolResultBlockParam = {
        type: 'tool_result', tool_use_id: msg.tool_call_id,
        content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content),
      };
      const prev = out[out.length - 1];
      if (prev?.role === 'user' && Array.isArray(prev.content) && prev.content.length > 0 && prev.content.every((b: any) => b?.type === 'tool_result')) {
        if (prev.content.some((b: any) => b.tool_use_id === msg.tool_call_id)) {
          throw new Error(`ANTHROPIC_TOOL_RESULT_ID_DUPLICATE: duplicate tool_call_id '${msg.tool_call_id}' in tool batch`);
        }
        prev.content.push(block);
      } else out.push({ role: 'user', content: [block] });
      continue;
    }
    if (msg.role === 'assistant' && msg.tool_calls?.length) {
      const blocks: any[] = structuredClone(msg.thinking_blocks ?? []);
      if (content) blocks.push({ type: 'text', text: content });
      for (const tc of msg.tool_calls) blocks.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input: parseAnthropicToolInput(tc.function.arguments) });
      out.push({ role: 'assistant', content: blocks });
      continue;
    }
    const blocks: any[] | string = Array.isArray(msg.content) ? msg.content.map(block => {
      if (block.type === 'text') return { type: 'text', text: block.text };
      const data = /^data:(image\/(?:png|jpeg|gif|webp));base64,([\s\S]+)$/.exec(block.image_url.url);
      return { type: 'image', source: data ? { type: 'base64', media_type: data[1] as 'image/png', data: data[2] } : { type: 'url', url: block.image_url.url } };
    }) : content;
    out.push({ role: msg.role === 'assistant' ? 'assistant' : 'user', content: blocks });
  }
  return out;
}

const extractSystemPrompt = (messages: Message[]): string | undefined => {
  const sys = messages.filter(m => m.role === 'system');
  return sys.length ? sys.map(m => (typeof m.content === 'string' ? m.content : '')).join('\n') : undefined;
};

const toAnthropicTools = (tools: ToolSchema[]): AnthropicTool[] =>
  tools.map(t => ({ name: t.name, description: t.description, input_schema: t.parameters as AnthropicTool.InputSchema }));

export function anthropicThinkingParams(
  reasoningEffort: string | undefined, maxTokens: number, modelMaxOutputTokens?: number,
): { thinking?: { type: 'enabled'; budget_tokens: number } | { type: 'adaptive' }; max_tokens: number; temperature?: number } {
  const hardCeiling = typeof modelMaxOutputTokens === 'number' && Number.isSafeInteger(modelMaxOutputTokens) && modelMaxOutputTokens > 0
    ? Math.min(maxTokens, modelMaxOutputTokens) : maxTokens;
  const level = reasoningEffort?.trim().toLowerCase();
  if (!level || isDisableReasoningLevel(level)) return { max_tokens: hardCeiling };
  if (level === 'adaptive') return { thinking: { type: 'adaptive' }, max_tokens: hardCeiling, temperature: 1 };
  const requested = THINKING_BUDGETS[level];
  if (!requested) return { max_tokens: hardCeiling };
  if (hardCeiling <= MIN_ANTHROPIC_THINKING_BUDGET) {
    throw new Error(`ANTHROPIC_THINKING_BUDGET_EXCEEDS_MAX_TOKENS: max_tokens (${hardCeiling}) must exceed minimum thinking budget (${MIN_ANTHROPIC_THINKING_BUDGET})`);
  }
  const effectiveBudget = Math.min(requested, Math.max(MIN_ANTHROPIC_THINKING_BUDGET, hardCeiling - Math.min(2048, Math.max(1, Math.floor(hardCeiling / 4)))));
  if (effectiveBudget >= hardCeiling) {
    throw new Error(`ANTHROPIC_THINKING_BUDGET_EXCEEDS_MAX_TOKENS: cannot fit thinking budget inside max_tokens (${hardCeiling})`);
  }
  return { thinking: { type: 'enabled', budget_tokens: effectiveBudget }, max_tokens: hardCeiling, temperature: 1 };
}

function errorResponse(method: 'chat' | 'chatStream', err: unknown, media: boolean): LLMResponse {
  const n = normalizeProviderError(err, { media });
  console.error(`[AnthropicProvider] ${method}() failed:`, n.message);
  return {
    content: null, finishReason: 'error', toolCalls: [], usage: {}, shouldExecuteTools: false, hasToolCalls: false,
    errorKind: 'provider_error', error: n.message, errorCode: n.errorCode, providerStatus: n.status, retryAfterMs: n.retryAfterMs,
  };
}

const mapStopReason = (stopReason: string | null | undefined): LLMResponse['finishReason'] =>
  stopReason === 'end_turn' || stopReason === 'stop_sequence' ? 'stop'
    : stopReason === 'max_tokens' ? 'length'
    : stopReason === 'tool_use' ? 'tool_calls'
    : stopReason || 'stop';

export class AnthropicProvider implements LLMProvider {
  private client_: Anthropic | null = null;
  private readonly config: { apiKey?: string; baseURL?: string; model?: string; capabilities?: ModelCapabilities };

  constructor(config: string | { apiKey?: string; baseURL?: string; model?: string; capabilities?: ModelCapabilities } = {}) {
    this.config = typeof config === 'string' ? { apiKey: config }
      : { ...config, ...(config.capabilities ? { capabilities: { ...config.capabilities } } : {}) };
  }

  getProviderIdentity(): string {
    let origin = 'anthropic';
    if (this.config.baseURL) {
      try { origin = new URL(this.config.baseURL).origin; } catch { /* default */ }
    }
    return `anthropic:${origin}`;
  }

  projectMessages(messages: Message[], model = this.getDefaultModel()): Message[] {
    return projectProviderMessages(messages, {
      supportsVision: this.getModelCapabilities(model)?.supportsVision === true,
      reasoning: 'tool-turn',
      targetModel: model,
      targetProvider: this.getProviderIdentity(),
    });
  }

  getModelCapabilities(model = this.getDefaultModel()): ModelCapabilities | undefined {
    return this.config.capabilities?.model === model ? { ...this.config.capabilities } : undefined;
  }

  private get client(): Anthropic {
    if (!this.client_) {
      if (!this.config.apiKey) throw new Error('LLM_CREDENTIAL_NOT_CONFIGURED');
      this.client_ = new Anthropic({ maxRetries: 0, apiKey: this.config.apiKey, baseURL: this.config.baseURL });
    }
    return this.client_;
  }

  getDefaultModel(): string { return this.config.model || 'claude-sonnet-4-20250929'; }

  private buildRequest(messages: Message[], tools: ToolSchema[], options?: LLMCallOptions) {
    const media = hasMessageAttachments(messages);
    const model = options?.model || this.getDefaultModel();
    const projected = this.projectMessages(messages, model);
    const modelCapabilities = this.getModelCapabilities(model);
    const effectiveEffort = modelCapabilities?.reasoning?.protocol === 'none' ? undefined : options?.reasoningEffort;
    const thinking = anthropicThinkingParams(effectiveEffort, options?.maxTokens || 4096, modelCapabilities?.maxOutputTokens);
    const rawSystem = extractSystemPrompt(projected);
    const rawTools = tools.length > 0 ? toAnthropicTools(tools) : undefined;
    const rawMessages = toAnthropicMessages(projected);
    const enableSystemCache = Boolean(rawSystem && (rawSystem.length >= 1024 || (rawTools && rawTools.length > 0)));
    const systemParam = enableSystemCache
      ? ([{ type: 'text', text: rawSystem!, cache_control: { type: 'ephemeral' } }] as any)
      : rawSystem;
    const toolsParam = rawTools?.length
      ? rawTools.map((t, i) => (i === rawTools.length - 1 ? ({ ...t, cache_control: { type: 'ephemeral' } } as any) : t))
      : undefined;
    const messagesParam = rawMessages.length >= 4 && (enableSystemCache || Boolean(toolsParam?.length))
      ? attachMessageCacheControl(rawMessages, rawMessages.length - 2)
      : rawMessages;
    const hasCacheControl = enableSystemCache || Boolean(toolsParam?.length) || messagesParam !== rawMessages;
    return {
      media,
      hasCacheControl,
      params: {
        model,
        system: systemParam,
        messages: messagesParam,
        tools: toolsParam,
        max_tokens: thinking.max_tokens,
        temperature: thinking.temperature ?? (options?.temperature ?? 0.0),
        ...(thinking.thinking ? { thinking: thinking.thinking as any } : {}),
      },
    };
  }

  async chat(messages: Message[], tools: ToolSchema[], options?: LLMCallOptions): Promise<LLMResponse> {
    const { media, params, hasCacheControl } = this.buildRequest(messages, tools, options);
    try {
      let res: { data: Anthropic.Message; response: Response };
      try {
        res = await this.client.messages.create(params, { signal: options?.signal }).withResponse();
      } catch (err) {
        if (hasCacheControl && isCacheControlRejectedError(err)) {
          console.warn('[AnthropicProvider] chat() cache_control rejected by upstream; retrying without cache_control');
          res = await this.client.messages.create(stripAnthropicCacheControl(params), { signal: options?.signal }).withResponse();
        } else throw err;
      }
      return { ...this.parseResponse(res.data), requestId: res.response.headers.get('request-id') ?? undefined };
    } catch (err) { return errorResponse('chat', err, media); }
  }

  async chatStream(messages: Message[], tools: ToolSchema[], callbacks: StreamCallbacks, options?: LLMCallOptions): Promise<LLMResponse> {
    const { media, params, hasCacheControl } = this.buildRequest(messages, tools, options);
    try {
      let stream: Awaited<ReturnType<typeof this.client.messages.stream>>;
      try {
        stream = await this.client.messages.stream(params, { signal: options?.signal });
      } catch (err) {
        if (hasCacheControl && isCacheControlRejectedError(err)) {
          console.warn('[AnthropicProvider] chatStream() cache_control rejected by upstream; retrying without cache_control');
          stream = await this.client.messages.stream(stripAnthropicCacheControl(params), { signal: options?.signal });
        } else throw err;
      }
      const toolIds = new Map<number, string>();
      for await (const event of stream) {
        callbacks.onActivity?.();
        if (event.type === 'content_block_start' && event.content_block.type === 'tool_use') {
          toolIds.set(event.index, event.content_block.id);
          await callbacks.onToolCallDelta?.({ index: event.index, id: event.content_block.id, function: { name: event.content_block.name, arguments: '' } });
        }
        if (event.type === 'content_block_delta') {
          const delta = event.delta as { type: string; partial_json?: string; thinking?: string; text?: string };
          if (delta.type === 'input_json_delta') {
            const id = toolIds.get(event.index);
            if (id) await callbacks.onToolCallDelta?.({ index: event.index, id, function: { arguments: delta.partial_json } });
          } else if (delta.type === 'thinking_delta' && delta.thinking) {
            await callbacks.onThinkingDelta?.(delta.thinking);
          } else if (delta.type === 'text_delta' && delta.text !== undefined) {
            await callbacks.onContentDelta(delta.text);
          }
        }
      }
      const finalMessage = await stream.finalMessage();
      const streamRequestId = (stream as { response?: Response }).response?.headers?.get('request-id')
        ?? (finalMessage as { _request_id?: string | null })._request_id ?? undefined;
      return { ...this.parseResponse(finalMessage), ...(streamRequestId ? { requestId: streamRequestId } : {}) };
    } catch (err) { return errorResponse('chatStream', err, media); }
  }

  private parseResponse(response: Anthropic.Message): LLMResponse {
    let content = '';
    const toolCalls: { id: string; name: string; arguments: Record<string, unknown> }[] = [];
    const thinkingBlocks = (response.content as unknown as Array<{ type: string; thinking?: string; signature?: string; data?: string }>)
      .filter(b => b.type === 'thinking' || b.type === 'redacted_thinking');
    for (const block of response.content) {
      if (block.type === 'text') content += block.text;
      else if (block.type === 'tool_use') {
        const tu = block as ToolUseBlock;
        toolCalls.push({ id: tu.id, name: tu.name, arguments: tu.input as Record<string, unknown> });
      }
    }
    const finishReason = mapStopReason(response.stop_reason);
    const cacheUsage = response.usage as typeof response.usage & { cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
    const usage: Record<string, number> = {};
    if (Number.isSafeInteger(cacheUsage?.input_tokens) && cacheUsage.input_tokens >= 0) {
      const cacheRead = cacheUsage.cache_read_input_tokens ?? 0;
      const cacheWrite = cacheUsage.cache_creation_input_tokens ?? 0;
      usage.prompt_tokens = cacheUsage.input_tokens + cacheRead + cacheWrite;
      usage.uncached_prompt_tokens = cacheUsage.input_tokens;
      usage.cached_tokens = cacheRead;
      if (cacheWrite > 0) usage.cache_write_tokens = cacheWrite;
    }
    if (Number.isSafeInteger(cacheUsage?.output_tokens) && cacheUsage.output_tokens >= 0) usage.completion_tokens = cacheUsage.output_tokens;
    return {
      content: content || null,
      ...(thinkingBlocks.length ? { thinkingBlocks, reasoningContent: thinkingBlocks.filter(b => b.type === 'thinking').map(b => b.thinking).join(''), _extra: { thinking_blocks: thinkingBlocks } } : {}),
      finishReason, toolCalls, usage, shouldExecuteTools: finishReason === 'tool_calls' && toolCalls.length > 0, hasToolCalls: toolCalls.length > 0,
    };
  }
}
