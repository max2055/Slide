import OpenAI from "openai";
import { projectProviderMessages, hasMessageAttachments } from './message-parts.js';
import { conservativePromptEstimate, FamilyTokenCounter, hasMedia } from './token-estimation.js';
import { isDisableReasoningLevel, isNativeOpenAIEndpoint, openAIModelCapabilities, type ModelCapabilities, type ModelReasoningConfig } from './model-context.js';
import type { LLMProvider, Message, ToolSchema, LLMResponse, LLMCallOptions, StreamCallbacks } from "./types.js";

const THINK_OPEN = /<\s*think(?:ing)?\s*>/i;
const THINK_CLOSE = /<\s*\/\s*think(?:ing)?\s*>/i;

export function retainPartialThinkOpenTag(value: string): string {
  const start = value.lastIndexOf('<');
  if (start === -1) return '';
  const suffix = value.slice(start);
  return /^<\s*(?:t|th|thi|thin|think|thinki|thinkin|thinking)?$/i.test(suffix) || /^<\s*think(?:ing)?\s*$/i.test(suffix) ? suffix : '';
}

export function retainPartialThinkCloseTag(value: string): string {
  const start = value.lastIndexOf('<');
  if (start === -1) return '';
  const suffix = value.slice(start);
  return /^<\s*$/.test(suffix) || /^<\s*\/\s*(?:t|th|thi|thin|think|thinki|thinkin|thinking)?$/i.test(suffix) || /^<\s*\/\s*think(?:ing)?\s*$/i.test(suffix) ? suffix : '';
}

export interface NormalizedProviderError { message: string; errorCode?: string; status?: number; retryAfterMs?: number; }

export function normalizeProviderError(error: unknown, options?: { media?: boolean }): NormalizedProviderError {
  const normalized = normalizeError(error);
  const headers = (error as { headers?: Headers | Record<string, string> })?.headers;
  const retry = headers instanceof Headers ? headers.get('retry-after') : headers?.['retry-after'];
  const delay = retry == null ? NaN : /^\d+(\.\d+)?$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
  return {
    ...normalized,
    ...(options?.media ? { message: `LLM_MEDIA_REQUEST_FAILED${normalized.status ? ` (${normalized.status})` : ''}` } : {}),
    ...(Number.isFinite(delay) ? { retryAfterMs: Math.max(0, delay) } : {}),
  };
}

function normalizeError(error: unknown): NormalizedProviderError {
  const candidate = error as { status?: unknown; code?: unknown; message?: unknown; error?: { message?: unknown } } | null;
  const status = Number(candidate?.status);
  const rawMessage = String(candidate?.message ?? candidate?.error?.message ?? error ?? 'Unknown provider error');
  const lower = rawMessage.toLowerCase();
  if (status === 402 || lower.includes('insufficient balance') || lower.includes('insufficient funds')) {
    return { status: 402, errorCode: 'LLM_INSUFFICIENT_BALANCE', message: '当前大模型服务余额不足，请充值或切换可用模型提供商后重试。' };
  }
  if (status === 401 || status === 403) return { status, errorCode: 'LLM_AUTHENTICATION_FAILED', message: '大模型服务认证失败，请检查 API Key 和提供商配置。' };
  if (status === 429) return { status, errorCode: 'LLM_RATE_LIMITED', message: '大模型服务达到频率或配额限制，请稍后重试或切换提供商。' };
  if (status >= 500 && status <= 599) return { status, errorCode: 'LLM_PROVIDER_UNAVAILABLE', message: '大模型服务暂时不可用，请稍后重试或切换提供商。' };
  return {
    ...(Number.isFinite(status) && status > 0 ? { status } : {}),
    ...(typeof candidate?.code === 'string' ? { errorCode: candidate.code } : /APIConnectionError|connection error|fetch failed/i.test(String((error as Error)?.name) + rawMessage) ? { errorCode: 'APIConnectionError' } : {}),
    message: rawMessage,
  };
}

function openAIErrorResponse(method: 'chat' | 'chatStream', err: unknown, media: boolean, silent?: boolean): LLMResponse {
  const n = normalizeProviderError(err, { media });
  if (!silent) console.error(`[OpenAIProvider] ${method}() failed:`, n.message);
  return {
    content: null, finishReason: "error", toolCalls: [], usage: {}, shouldExecuteTools: false, hasToolCalls: false,
    errorKind: "provider_error", error: n.message, errorCode: n.errorCode, providerStatus: n.status, retryAfterMs: n.retryAfterMs,
  };
}

export function buildOpenAIReasoningParams(
  reasoningEffort: string | undefined,
  config?: ModelReasoningConfig,
): Record<string, unknown> {
  const raw = reasoningEffort?.trim();
  if (!raw) return {};
  const level = raw.toLowerCase();
  const protocol = config?.protocol;
  if (protocol === 'none' || protocol === 'anthropic_thinking') return {};
  if (protocol === 'deepseek_thinking') {
    if (isDisableReasoningLevel(level)) return { reasoning_effort: 'none', thinking: { type: 'disabled' } };
    if (level === 'on' || level === 'enabled' || level === 'true') return { thinking: { type: 'enabled' } };
    return { reasoning_effort: level, thinking: { type: 'enabled' } };
  }
  if (protocol === 'enable_thinking') {
    return { enable_thinking: !isDisableReasoningLevel(level) };
  }
  if (protocol === 'chat_template_kwargs') {
    if (isDisableReasoningLevel(level)) return { chat_template_kwargs: { thinking: false } };
    if (level === 'on' || level === 'enabled' || level === 'true') return { chat_template_kwargs: { thinking: true } };
    return { chat_template_kwargs: { thinking: true, reasoning_effort: level } };
  }
  return { reasoning_effort: level };
}

function isReasoningParamRejectedError(err: unknown): boolean {
  const status = Number((err as { status?: unknown })?.status);
  if (status !== 400 && status !== 422) return false;
  const msg = String((err as { message?: unknown; error?: { message?: unknown } })?.message ?? (err as { error?: { message?: unknown } })?.error?.message ?? err ?? '').toLowerCase();
  return msg.includes('reasoning_effort') || msg.includes('enable_thinking') || msg.includes('chat_template_kwargs')
    || (msg.includes('thinking') && (msg.includes('unknown') || msg.includes('unrecognized') || msg.includes('unsupported') || msg.includes('not supported') || msg.includes('invalid') || msg.includes('not allowed') || msg.includes('extra')));
}

function isTemperatureRejectedError(err: unknown): boolean {
  const status = Number((err as { status?: unknown })?.status);
  if (status !== 400 && status !== 422) return false;
  const msg = String((err as { message?: unknown; error?: { message?: unknown } })?.message ?? (err as { error?: { message?: unknown } })?.error?.message ?? err ?? '').toLowerCase();
  return msg.includes('temperature') && (msg.includes('unsupported') || msg.includes('not supported') || msg.includes('invalid') || msg.includes('not allowed') || msg.includes('must be') || msg.includes('only the default'));
}

function isStreamOptionsRejectedError(err: unknown): boolean {
  const status = Number((err as { status?: unknown })?.status);
  const msg = String((err as { message?: unknown })?.message ?? err ?? '').toLowerCase();
  return status === 400 && (msg.includes('stream_options') || msg.includes('include_usage') || msg.includes('unrecognized') || msg.includes('unknown'));
}

export class OpenAIProvider implements LLMProvider {
  private client: OpenAI;
  private model: string;
  private readonly tokenCounter = new FamilyTokenCounter();
  private readonly nativeOpenAI: boolean;
  private readonly capabilities?: ModelCapabilities;
  private readonly providerIdentity: string;

  constructor(opts: { apiKey: string; baseURL?: string; model?: string; capabilities?: ModelCapabilities; defaultHeaders?: Record<string, string> }) {
    this.client = new OpenAI({ maxRetries: 0, apiKey: opts.apiKey, baseURL: opts.baseURL || undefined, defaultHeaders: opts.defaultHeaders });
    this.model = opts.model || "gpt-4.1";
    this.nativeOpenAI = isNativeOpenAIEndpoint(this.client.baseURL);
    this.capabilities = opts.capabilities ? { ...opts.capabilities } : undefined;
    let origin = 'openai';
    try { origin = new URL(this.client.baseURL).origin; } catch { /* default */ }
    this.providerIdentity = `openai:${origin}`;
  }

  getProviderIdentity(): string { return this.providerIdentity; }

  projectMessages(messages: Message[], model = this.getDefaultModel()): Message[] {
    const caps = this.getModelCapabilities(model);
    const replayReasoning = caps?.reasoning
      ? (caps.reasoning.protocol !== 'none' ? 'tool-turn' : 'omit')
      : (/deepseek|kimi|glm/i.test(model) ? 'tool-turn' : 'omit');
    return projectProviderMessages(messages, {
      supportsVision: caps?.supportsVision === true,
      reasoning: replayReasoning,
      targetModel: model,
      targetProvider: this.providerIdentity,
    }).map(({ role, content, tool_calls, tool_call_id, reasoning_content, source, ...rest }) => {
      const extra = (rest as any)._extra;
      return {
        role, content, tool_calls, tool_call_id, source,
        ...(extra && Object.hasOwn(extra, 'reasoning_content') ? {} : { reasoning_content }),
        ...(extra ? { _extra: structuredClone(extra) } : {}),
      };
    });
  }

  getModelCapabilities(model = this.model): ModelCapabilities | undefined {
    if (this.capabilities?.model === model) return { ...this.capabilities };
    return this.nativeOpenAI ? openAIModelCapabilities(model) : undefined;
  }

  countPromptTokens(messages: Message[], tools: ToolSchema[], model = this.model) {
    if (hasMedia(messages)) return undefined;
    const native = this.nativeOpenAI ? this.tokenCounter.count(messages, tools, model) : undefined;
    return native ?? conservativePromptEstimate(messages.map(toOpenAIMessage) as Message[], tools.map(toOpenAITool), model, 'TOKENIZER_UNSUPPORTED');
  }

  invalidateTokenCache(): void { this.tokenCounter.invalidate(); }
  getDefaultModel(): string { return this.model; }

  private prepareInput(messages: Message[], options?: LLMCallOptions) {
    const media = hasMessageAttachments(messages);
    const projected = messages.some(m => m.messageParts || Array.isArray(m.content) || (m as any).attachments || m.replayModel || m.replayProvider || m.thinking_blocks)
      ? this.projectMessages(messages, options?.model) : messages;
    return { media, projected };
  }

  async chat(messages: Message[], tools: ToolSchema[], options?: LLMCallOptions): Promise<LLMResponse> {
    const { media, projected } = this.prepareInput(messages, options);
    const model = options?.model || this.model;
    const reasoningParams = buildOpenAIReasoningParams(options?.reasoningEffort, this.getModelCapabilities(model)?.reasoning);
    const baseParams = {
      model, messages: projected.map(toOpenAIMessage),
      tools: tools.length > 0 ? tools.map(toOpenAITool) : undefined,
      temperature: options?.temperature ?? 0, max_tokens: options?.maxTokens,
    };
    const hasReasoning = Object.keys(reasoningParams).length > 0;
    const executeChat = async (withReasoning: boolean, withTemperature: boolean) => {
      const { temperature, ...withoutTemp } = baseParams;
      const core = withTemperature ? baseParams : withoutTemp;
      return this.client.chat.completions.create({ ...core, ...(withReasoning && hasReasoning ? reasoningParams : {}) } as any, { signal: options?.signal });
    };
    try {
      let response: OpenAI.ChatCompletion & { _request_id?: string | null };
      let withReasoning = hasReasoning;
      let withTemperature = true;
      for (;;) {
        try {
          response = await executeChat(withReasoning, withTemperature);
          break;
        } catch (err) {
          if (withReasoning && isReasoningParamRejectedError(err)) {
            console.warn(`[OpenAIProvider] chat() reasoning params rejected by upstream for model ${model}; retrying without reasoning params`);
            withReasoning = false;
            continue;
          }
          if (withTemperature && isTemperatureRejectedError(err)) {
            console.warn(`[OpenAIProvider] chat() temperature rejected by upstream for model ${model}; retrying without temperature`);
            withTemperature = false;
            continue;
          }
          throw err;
        }
      }
      return { ...parseOpenAIResponse(response), requestId: response._request_id ?? undefined };
    } catch (err) { return openAIErrorResponse('chat', err, media); }
  }

  async chatStream(messages: Message[], tools: ToolSchema[], callbacks: StreamCallbacks, options?: LLMCallOptions): Promise<LLMResponse> {
    const { media, projected } = this.prepareInput(messages, options);
    const model = options?.model || this.model;
    const reasoningParams = buildOpenAIReasoningParams(options?.reasoningEffort, this.getModelCapabilities(model)?.reasoning);
    const hasReasoning = Object.keys(reasoningParams).length > 0;
    try {
      const coreParams = {
        model, messages: projected.map(toOpenAIMessage),
        tools: tools.length > 0 ? tools.map(toOpenAITool) : undefined,
        temperature: options?.temperature ?? 0, max_tokens: options?.maxTokens, stream: true as const,
      };
      const createStream = async (withReasoning: boolean, withTemperature: boolean) => {
        const { temperature: _t, ...withoutTemp } = coreParams;
        const base = withTemperature ? coreParams : withoutTemp;
        const params = withReasoning && hasReasoning ? { ...base, ...reasoningParams } : base;
        try {
          return await this.client.chat.completions.create({ ...params, stream_options: { include_usage: true } } as any, { signal: options?.signal });
        } catch (err) {
          if (withReasoning && hasReasoning && isReasoningParamRejectedError(err)) throw err;
          if (withTemperature && isTemperatureRejectedError(err)) throw err;
          if (isStreamOptionsRejectedError(err)) {
            return await this.client.chat.completions.create(params as any, { signal: options?.signal });
          }
          throw err;
        }
      };
      let stream: Awaited<ReturnType<typeof this.client.chat.completions.create>>;
      let withReasoning = hasReasoning;
      let withTemperature = true;
      for (;;) {
        try {
          stream = await createStream(withReasoning, withTemperature);
          break;
        } catch (err) {
          if (withReasoning && isReasoningParamRejectedError(err)) {
            console.warn(`[OpenAIProvider] chatStream() reasoning params rejected by upstream for model ${model}; retrying without reasoning params`);
            withReasoning = false;
            continue;
          }
          if (withTemperature && isTemperatureRejectedError(err)) {
            console.warn(`[OpenAIProvider] chatStream() temperature rejected by upstream for model ${model}; retrying without temperature`);
            withTemperature = false;
            continue;
          }
          throw err;
        }
      }

      let content = "", finishReason = "error", reasoningContent = "", thinkTagBuffer = "", inThinkTag = false;
      let usage: Record<string, number> = {};
      const toolCalls: Record<number, { id: string; name: string; arguments: string }> = {};

      const accumulateToolDeltas = async (deltas?: any[]) => {
        if (!deltas) return;
        for (const tc of deltas) {
          const idx = tc.index ?? 0;
          toolCalls[idx] ??= { id: tc.id || "", name: tc.function?.name || "", arguments: "" };
          if (tc.id) toolCalls[idx].id = tc.id;
          if (tc.function?.name) toolCalls[idx].name = tc.function.name;
          if (tc.function?.arguments) toolCalls[idx].arguments += tc.function.arguments;
          await callbacks.onToolCallDelta?.({ ...tc, index: idx, ...(toolCalls[idx].id ? { id: toolCalls[idx].id } : {}) });
        }
      };

      for await (const chunk of stream as unknown as AsyncIterable<any>) {
        callbacks.onActivity?.();
        if (chunk.choices?.[0]?.finish_reason) finishReason = chunk.choices[0].finish_reason;
        if (chunk.usage) {
          usage = extractOpenAIUsage(chunk.usage, true);
        }
        const delta = chunk.choices?.[0]?.delta;
        const rc = (delta as any)?.reasoning_content || '';
        if (rc) { reasoningContent += rc; await callbacks.onThinkingDelta?.(rc); }
        const deltaContent = delta?.content || '';
        if (deltaContent) {
          thinkTagBuffer += deltaContent;
          while (thinkTagBuffer) {
            const match = (inThinkTag ? THINK_CLOSE : THINK_OPEN).exec(thinkTagBuffer);
            const partial = match ? '' : (inThinkTag ? retainPartialThinkCloseTag(thinkTagBuffer) : retainPartialThinkOpenTag(thinkTagBuffer));
            const chunkText = thinkTagBuffer.slice(0, match ? match.index : thinkTagBuffer.length - partial.length);
            if (chunkText) {
              if (inThinkTag) { reasoningContent += chunkText; await callbacks.onThinkingDelta?.(chunkText); }
              else { content += chunkText; await callbacks.onContentDelta(chunkText); }
            }
            if (!match) { thinkTagBuffer = partial; break; }
            thinkTagBuffer = thinkTagBuffer.slice(match.index + match[0].length);
            inThinkTag = !inThinkTag;
          }
        }
        await accumulateToolDeltas(delta?.tool_calls);
      }

      if (thinkTagBuffer) {
        if (inThinkTag) { reasoningContent += thinkTagBuffer; await callbacks.onThinkingDelta?.(thinkTagBuffer); }
        else { content += thinkTagBuffer; await callbacks.onContentDelta(thinkTagBuffer); }
      }

      const parsedToolCalls = Object.values(toolCalls).map(tc => ({ id: tc.id, name: tc.name, ...parseToolArguments(tc.arguments) }));
      const streamRequestId = (stream as { _request_id?: string | null; response?: Response })._request_id
        ?? (stream as { response?: Response }).response?.headers?.get('x-request-id') ?? undefined;
      return {
        content: content || null, reasoningContent: reasoningContent || null, finishReason, toolCalls: parsedToolCalls, usage,
        ...(streamRequestId ? { requestId: streamRequestId } : {}),
        ...(finishReason === 'error' ? { error: 'Provider stream ended without a finish reason', errorKind: 'provider_error', errorCode: 'INCOMPLETE_STREAM' } : {}),
        shouldExecuteTools: finishReason === 'tool_calls' && parsedToolCalls.length > 0, hasToolCalls: parsedToolCalls.length > 0,
        ...(reasoningContent ? { _extra: { reasoning_content: reasoningContent } } as any : {}),
      };
    } catch (err) { return openAIErrorResponse('chatStream', err, media, options?.signal?.aborted); }
  }
}

function toOpenAIMessage(msg: Message): OpenAI.ChatCompletionMessageParam {
  const extra = (msg as any)._extra as Record<string, unknown> | undefined;
  const reasoningContent = msg.reasoning_content || (extra?.reasoning_content as string | undefined);
  if (msg.role === "system") return { role: "system", content: msg.content as string, ...extra };
  if (msg.role === "tool") {
    return { role: "tool", tool_call_id: (msg as any).tool_call_id || "", content: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content), ...extra };
  }
  if (msg.role === "assistant" && (msg as any).tool_calls) {
    return {
      role: "assistant", content: typeof msg.content === "string" ? msg.content : null,
      tool_calls: (msg as any).tool_calls.map((tc: any) => ({
        id: tc.id, type: "function" as const,
        function: { name: tc.function?.name || tc.name, arguments: normalizeSerializedToolArguments(tc.function?.arguments ?? tc.arguments) },
      })),
      ...(reasoningContent ? { reasoning_content: reasoningContent } : {}), ...extra,
    };
  }
  return {
    role: msg.role === "assistant" ? "assistant" : "user",
    content: Array.isArray(msg.content) ? msg.content.map(b => b.type === 'text' ? { type: 'text', text: b.text } : { type: 'image_url', image_url: b.image_url }) : msg.content ?? "",
    ...(msg.role === "assistant" && reasoningContent ? { reasoning_content: reasoningContent } : {}), ...extra,
  } as OpenAI.ChatCompletionMessageParam;
}

const toOpenAITool = (tool: ToolSchema): OpenAI.ChatCompletionTool =>
  ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.parameters as Record<string, unknown> } });

function parseOpenAIResponse(response: OpenAI.ChatCompletion): LLMResponse {
  const choice = response.choices?.[0], msg = choice?.message;
  const rawContent = typeof msg?.content === "string" ? msg.content : "";
  const toolCalls = (msg?.tool_calls || []).map(tc => ({ id: tc.id, name: tc.function.name, ...parseToolArguments(tc.function.arguments) }));
  let reasoningContent = ((msg as any)?.reasoning_content as string | undefined) || "", content = rawContent;
  if (!reasoningContent && THINK_OPEN.test(rawContent)) {
    const blocks: string[] = [];
    content = rawContent.replace(/<\s*think(?:ing)?\s*>([\s\S]*?)<\s*\/\s*think(?:ing)?\s*>/gi, (_m, inner: string) => { if (inner) blocks.push(inner); return ''; });
    if (blocks.length) reasoningContent = blocks.join('');
  }
  const result: LLMResponse = {
    content: content || null, ...(reasoningContent ? { reasoningContent } : {}), finishReason: choice?.finish_reason ?? "error", toolCalls,
    usage: response.usage ? extractOpenAIUsage(response.usage, false) : {},
    shouldExecuteTools: choice?.finish_reason === 'tool_calls' && toolCalls.length > 0, hasToolCalls: toolCalls.length > 0,
  };
  if (reasoningContent) (result as any)._extra = { reasoning_content: reasoningContent };
  return result;
}

function extractOpenAIUsage(raw: any, includeUncached: boolean): Record<string, number> {
  const promptTokens = raw?.prompt_tokens;
  const completionTokens = raw?.completion_tokens;
  const cached = raw?.prompt_tokens_details?.cached_tokens
    ?? (typeof raw?.prompt_cache_hit_tokens === 'number' ? raw.prompt_cache_hit_tokens : undefined);
  const uncached = typeof raw?.prompt_cache_miss_tokens === 'number'
    ? raw.prompt_cache_miss_tokens
    : (cached !== undefined && typeof promptTokens === 'number' ? Math.max(0, promptTokens - cached) : undefined);
  return {
    ...(promptTokens !== undefined ? { prompt_tokens: promptTokens } : {}),
    ...(completionTokens !== undefined ? { completion_tokens: completionTokens } : {}),
    ...(cached !== undefined ? { cached_tokens: cached } : {}),
    ...(includeUncached && cached !== undefined && uncached !== undefined ? { uncached_prompt_tokens: uncached } : {}),
  };
}

function parseToolArguments(raw: string): { arguments: Record<string, unknown>; rawArguments?: string; parseError?: string } {
  if (typeof raw !== 'string' || !raw.trim()) return { arguments: {} };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { arguments: parsed as Record<string, unknown> };
    }
    return { arguments: {}, rawArguments: raw, parseError: 'Tool arguments must be a JSON object' };
  } catch (err) {
    return { arguments: {}, rawArguments: raw, parseError: err instanceof Error ? err.message : 'Invalid JSON' };
  }
}

function normalizeSerializedToolArguments(raw: unknown): string {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return '{}';
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return raw;
      return JSON.stringify({ _malformed_arguments_excerpt: trimmed.slice(0, 200) });
    } catch {
      return JSON.stringify({ _malformed_arguments_excerpt: trimmed.slice(0, 200) });
    }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return JSON.stringify(raw);
  return '{}';
}
