/**
 * OpenAIProvider — implements LLMProvider via OpenAI-compatible API.
 *
 * Supports OpenAI, DeepSeek, Aliyun (Qwen), Kimi, Ollama, and any
 * other OpenAI-compatible endpoint. Configured with apiKey + optional baseURL.
 */

import OpenAI from "openai";
import { projectProviderMessages, hasMessageAttachments } from './message-parts.js';
import { conservativePromptEstimate, FamilyTokenCounter, hasMedia } from './token-estimation.js';
import { isNativeOpenAIEndpoint, openAIModelCapabilities, type ModelCapabilities } from './model-context.js';
import type {
  LLMProvider,
  Message,
  ToolSchema,
  LLMResponse,
  LLMCallOptions,
  StreamCallbacks,
} from "./types.js";

/** Keep only a suffix that can still become a split <think> opening tag. */
export function retainPartialThinkOpenTag(value: string): string {
  const start = value.lastIndexOf('<');
  if (start === -1) return '';
  const suffix = value.slice(start);
  return /^<\s*(?:t|th|thi|thin|think|thinki|thinkin|thinking)?$/i.test(suffix)
    || /^<\s*think(?:ing)?\s*$/i.test(suffix) ? suffix : '';
}

/** Keep only a suffix that can still become a split </think> closing tag. */
export function retainPartialThinkCloseTag(value: string): string {
  const start = value.lastIndexOf('<');
  if (start === -1) return '';
  const suffix = value.slice(start);
  return /^<\s*$/.test(suffix)
    || /^<\s*\/\s*(?:t|th|thi|thin|think|thinki|thinkin|thinking)?$/i.test(suffix)
    || /^<\s*\/\s*think(?:ing)?\s*$/i.test(suffix) ? suffix : '';
}

export interface NormalizedProviderError {
  message: string;
  errorCode?: string;
  status?: number;
  retryAfterMs?: number;
}

/** Convert provider HTTP failures into messages an operator can act on. */
export function normalizeProviderError(error: unknown, options?: { media?: boolean }): NormalizedProviderError {
  const normalized = normalizeError(error);
  const headers = (error as { headers?: Headers | Record<string, string> })?.headers;
  const retry = headers instanceof Headers ? headers.get('retry-after') : headers?.['retry-after'];
  const delay = retry == null ? NaN : /^\d+(\.\d+)?$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
  return { ...normalized, ...(options?.media ? { message: `LLM_MEDIA_REQUEST_FAILED${normalized.status ? ` (${normalized.status})` : ''}` } : {}),
    ...(Number.isFinite(delay) ? { retryAfterMs: Math.max(0, delay) } : {}) };
}
function normalizeError(error: unknown): NormalizedProviderError {
  const candidate = error as { status?: unknown; code?: unknown; message?: unknown; error?: { message?: unknown } } | null;
  const status = Number(candidate?.status);
  const rawMessage = String(candidate?.message ?? candidate?.error?.message ?? error ?? 'Unknown provider error');
  const lower = rawMessage.toLowerCase();
  if (status === 402 || lower.includes('insufficient balance') || lower.includes('insufficient funds')) {
    return {
      status: 402,
      errorCode: 'LLM_INSUFFICIENT_BALANCE',
      message: '当前大模型服务余额不足，请充值或切换可用模型提供商后重试。',
    };
  }
  if (status === 401 || status === 403) {
    return { status, errorCode: 'LLM_AUTHENTICATION_FAILED', message: '大模型服务认证失败，请检查 API Key 和提供商配置。' };
  }
  if (status === 429) {
    return { status, errorCode: 'LLM_RATE_LIMITED', message: '大模型服务达到频率或配额限制，请稍后重试或切换提供商。' };
  }
  if (status >= 500 && status <= 599) {
    return { status, errorCode: 'LLM_PROVIDER_UNAVAILABLE', message: '大模型服务暂时不可用，请稍后重试或切换提供商。' };
  }
  return {
    ...(Number.isFinite(status) && status > 0 ? { status } : {}),
    ...(typeof candidate?.code === 'string' ? { errorCode: candidate.code } : /APIConnectionError|connection error|fetch failed/i.test(String((error as Error)?.name) + rawMessage) ? { errorCode: 'APIConnectionError' } : {}),
    message: rawMessage,
  };
}

export class OpenAIProvider implements LLMProvider {
  projectMessages(messages: Message[], model = this.getDefaultModel()): Message[] {
    return projectProviderMessages(messages, { supportsVision: this.getModelCapabilities(model)?.supportsVision === true,
      reasoning: /deepseek|kimi|glm/i.test(model) ? 'tool-turn' : 'omit' }).map(message => {
      // Keep transport inputs plus the source boundary used by repeated projection.
      // Extras remain opaque so SDK-specific overrides retain existing behavior.
      const { role, content, tool_calls, tool_call_id, reasoning_content, source } = message;
      const extra = (message as any)._extra;
      // Preserve source through repeated projection so the runtime clock never
      // becomes the latest factual user turn and drops required tool reasoning.
      return { role, content, tool_calls, tool_call_id, source,
        // The transport spreads extras last. Do not budget the overwritten
        // local reasoning copy; retain the complete effective extra unchanged.
        ...(extra && Object.hasOwn(extra, 'reasoning_content') ? {} : { reasoning_content }),
        ...(extra ? { _extra: structuredClone(extra) } : {}) };
    });
  }
  private client: OpenAI;
  private model: string;
  private readonly tokenCounter = new FamilyTokenCounter();
  private readonly nativeOpenAI: boolean;
  private readonly capabilities?: ModelCapabilities;

  constructor(opts: {
    apiKey: string;
    baseURL?: string;
    model?: string;
    capabilities?: ModelCapabilities;
    defaultHeaders?: Record<string, string>;
  }) {
    this.client = new OpenAI({
      maxRetries: 0, // Runtime owns the shared attempt/recovery budget.
      apiKey: opts.apiKey,
      baseURL: opts.baseURL || undefined,
      defaultHeaders: opts.defaultHeaders,
    });
    this.model = opts.model || "gpt-4.1";
    this.nativeOpenAI = isNativeOpenAIEndpoint(this.client.baseURL);
    this.capabilities = opts.capabilities ? { ...opts.capabilities } : undefined;
  }

  getModelCapabilities(model = this.model): ModelCapabilities | undefined {
    if (this.capabilities?.model === model) return { ...this.capabilities };
    return this.nativeOpenAI ? openAIModelCapabilities(model) : undefined;
  }
  countPromptTokens(messages: Message[], tools: ToolSchema[], model = this.model) {
    if (hasMedia(messages)) return undefined;
    const native = this.nativeOpenAI ? this.tokenCounter.count(messages, tools, model) : undefined;
    if (native) return native;
    // Count exactly the representation sent by chat/chatStream. Local routing,
    // permission metadata and fields overwritten by extras are not wire input.
    // This remains a byte upper bound, never a tokenizer or provider usage.
    return conservativePromptEstimate(messages.map(toOpenAIMessage) as Message[], tools.map(toOpenAITool), model, 'TOKENIZER_UNSUPPORTED');
  }
  invalidateTokenCache(): void { this.tokenCounter.invalidate(); }

  getDefaultModel(): string {
    return this.model;
  }

  async chat(
    messages: Message[],
    tools: ToolSchema[],
    options?: LLMCallOptions,
  ): Promise<LLMResponse> {
    const media = hasMessageAttachments(messages);
    if (messages.some(m => m.messageParts || Array.isArray(m.content) || (m as any).attachments)) messages = this.projectMessages(messages, options?.model);
    try {
      const response = await this.client.chat.completions.create({
        model: options?.model || this.model,
        messages: messages.map(toOpenAIMessage),
        tools: tools.length > 0 ? tools.map(toOpenAITool) : undefined,
        temperature: options?.temperature ?? 0,
        max_tokens: options?.maxTokens,
      }, { signal: options?.signal });

      return { ...parseOpenAIResponse(response), requestId: response._request_id ?? undefined };
    } catch (err) {
      const normalized = normalizeProviderError(err, { media });
      const message = normalized.message;
      console.error("[OpenAIProvider] chat() failed:", message);
      return {
        content: null,
        finishReason: "error",
        toolCalls: [],
        usage: {},
        shouldExecuteTools: false,
        hasToolCalls: false,
        errorKind: "provider_error",
        error: message,
        errorCode: normalized.errorCode,
        providerStatus: normalized.status,
        retryAfterMs: normalized.retryAfterMs,
      };
    }
  }

  async chatStream(
    messages: Message[],
    tools: ToolSchema[],
    callbacks: StreamCallbacks,
    options?: LLMCallOptions,
  ): Promise<LLMResponse> {
    const media = hasMessageAttachments(messages);
    if (messages.some(m => m.messageParts || Array.isArray(m.content) || (m as any).attachments)) messages = this.projectMessages(messages, options?.model);
    try {
      const baseParams = {
        model: options?.model || this.model,
        messages: messages.map(toOpenAIMessage),
        tools: tools.length > 0 ? tools.map(toOpenAITool) : undefined,
        temperature: options?.temperature ?? 0,
        max_tokens: options?.maxTokens,
        stream: true as const,
        ...(options?.reasoningEffort ? { reasoning_effort: options.reasoningEffort } as any : {}),
      };
      let stream: Awaited<ReturnType<typeof this.client.chat.completions.create>>;
      try {
        stream = await this.client.chat.completions.create(
          { ...baseParams, stream_options: { include_usage: true } },
          { signal: options?.signal },
        );
      } catch (err) {
        const status = Number((err as { status?: unknown })?.status);
        const msg = String((err as { message?: unknown })?.message ?? err ?? '').toLowerCase();
        if (status === 400 && (msg.includes('stream_options') || msg.includes('include_usage') || msg.includes('unrecognized') || msg.includes('unknown'))) {
          stream = await this.client.chat.completions.create(baseParams, { signal: options?.signal });
        } else {
          throw err;
        }
      }

      let content = "";
      let finishReason = "error";
      let usage: Record<string, number> = {};
      let reasoningContent = "";
      // Track partial <think> tag streaming across chunks.
      // Some models (e.g. DeepSeek without native thinking mode) embed reasoning
      // inside <think>...</think> tags in the content field rather than using
      // the reasoning_content delta field.
      let thinkTagBuffer = "";
      let inThinkTag = false;
      const THINK_OPEN = /<\s*think(?:ing)?\s*>/i;
      const THINK_CLOSE = /<\s*\/\s*think(?:ing)?\s*>/i;
      const toolCalls: Record<number, { id: string; name: string; arguments: string }> = {};

      for await (const chunk of stream as unknown as AsyncIterable<any>) {
        callbacks.onActivity?.();
        if (chunk.choices?.[0]?.finish_reason) finishReason = chunk.choices[0].finish_reason;
        if (chunk.usage) usage = { prompt_tokens: chunk.usage.prompt_tokens, completion_tokens: chunk.usage.completion_tokens, ...(chunk.usage.prompt_tokens_details?.cached_tokens !== undefined ? { cached_tokens: chunk.usage.prompt_tokens_details.cached_tokens } : {}) };
        const delta = chunk.choices?.[0]?.delta;
        const hasReasoningField = !!(delta as any)?.reasoning_content;

        // Native reasoning_content path (DeepSeek with thinking mode enabled)
        if (hasReasoningField) {
          const rc = (delta as any).reasoning_content || '';
          reasoningContent += rc;
          if (rc && callbacks.onThinkingDelta) await callbacks.onThinkingDelta(rc);
        }

        const deltaContent = delta?.content || '';
        if (!deltaContent) {
          // Still check tool calls even without content
          if (delta?.tool_calls) {
            for (const tc of delta.tool_calls) {
              const idx = tc.index ?? 0;
              if (!toolCalls[idx]) {
                toolCalls[idx] = { id: tc.id || "", name: tc.function?.name || "", arguments: "" };
              }
              if (tc.id) toolCalls[idx].id = tc.id;
              if (tc.function?.name) toolCalls[idx].name = tc.function.name;
              if (tc.function?.arguments) toolCalls[idx].arguments += tc.function.arguments;
              await callbacks.onToolCallDelta?.({ ...tc, index: idx, ...(toolCalls[idx].id ? { id: toolCalls[idx].id } : {}) });
            }
          }
          continue;
        }

        // ── <think> tag stripping for models that embed reasoning in content ──
        // Stream both reasoning and answer deltas incrementally, retaining only
        // a bounded partial opening/closing tag suffix across chunks.
        thinkTagBuffer += deltaContent;

        // Always parse the accumulated buffer, including any previous tag prefix.
        // Loop so adjacent reasoning blocks in one delta cannot reach the answer.
        while (thinkTagBuffer) {
          if (inThinkTag) {
            const closeMatch = THINK_CLOSE.exec(thinkTagBuffer);
            const partial = closeMatch ? '' : retainPartialThinkCloseTag(thinkTagBuffer);
            const end = closeMatch ? closeMatch.index : thinkTagBuffer.length - partial.length;
            const reasoningText = thinkTagBuffer.slice(0, end);
            if (reasoningText) {
              reasoningContent += reasoningText;
              await callbacks.onThinkingDelta?.(reasoningText);
            }
            if (!closeMatch) {
              thinkTagBuffer = partial;
              break;
            }
            thinkTagBuffer = thinkTagBuffer.slice(closeMatch.index + closeMatch[0].length);
            inThinkTag = false;
          } else {
            const openMatch = THINK_OPEN.exec(thinkTagBuffer);
            const partial = openMatch ? '' : retainPartialThinkOpenTag(thinkTagBuffer);
            const end = openMatch ? openMatch.index : thinkTagBuffer.length - partial.length;
            const safeContent = thinkTagBuffer.slice(0, end);
            if (safeContent) {
              content += safeContent;
              await callbacks.onContentDelta(safeContent);
            }
            if (!openMatch) {
              thinkTagBuffer = partial;
              break;
            }
            thinkTagBuffer = thinkTagBuffer.slice(openMatch.index + openMatch[0].length);
            inThinkTag = true;
          }
        }

        if (delta?.tool_calls) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            if (!toolCalls[idx]) {
              toolCalls[idx] = { id: tc.id || "", name: tc.function?.name || "", arguments: "" };
            }
            if (tc.id) toolCalls[idx].id = tc.id;
            if (tc.function?.name) toolCalls[idx].name = tc.function.name;
            if (tc.function?.arguments) toolCalls[idx].arguments += tc.function.arguments;
            await callbacks.onToolCallDelta?.({ ...tc, index: idx, ...(toolCalls[idx].id ? { id: toolCalls[idx].id } : {}) });
          }
        }
      }

      // An unfinished opening tag outside reasoning is ordinary answer text.
      if (thinkTagBuffer) {
        if (inThinkTag) {
          reasoningContent += thinkTagBuffer;
          await callbacks.onThinkingDelta?.(thinkTagBuffer);
        } else {
          content += thinkTagBuffer;
          await callbacks.onContentDelta(thinkTagBuffer);
        }
      }

      const parsedToolCalls = Object.values(toolCalls).map((tc) => ({
        id: tc.id,
        name: tc.name,
        arguments: safeParseJSON(tc.arguments),
      }));

      const streamRequestId = (stream as { _request_id?: string | null; response?: Response })._request_id
        ?? (stream as { response?: Response }).response?.headers?.get('x-request-id') ?? undefined;
      return {
        content: content || null,
        reasoningContent: reasoningContent || null,
        finishReason,
        toolCalls: parsedToolCalls,
        usage,
        ...(streamRequestId ? { requestId: streamRequestId } : {}),
        ...(finishReason === 'error' ? { error: 'Provider stream ended without a finish reason', errorKind: 'provider_error', errorCode: 'INCOMPLETE_STREAM' } : {}),
        shouldExecuteTools: finishReason === 'tool_calls' && parsedToolCalls.length > 0,
        hasToolCalls: parsedToolCalls.length > 0,
        // Preserve reasoning_content for DeepSeek thinking mode (required on next turn)
        ...(reasoningContent ? { _extra: { reasoning_content: reasoningContent } } as any : {}),
      };
    } catch (err) {
      const normalized = normalizeProviderError(err, { media });
      const message = normalized.message;
      if (!options?.signal?.aborted) console.error("[OpenAIProvider] chatStream() failed:", message);
      return {
        content: null,
        finishReason: "error",
        toolCalls: [],
        usage: {},
        shouldExecuteTools: false,
        hasToolCalls: false,
        errorKind: "provider_error",
        error: message,
        errorCode: normalized.errorCode,
        providerStatus: normalized.status,
        retryAfterMs: normalized.retryAfterMs,
      };
    }
  }
}

// ── Helpers ──

function toOpenAIMessage(msg: Message): OpenAI.ChatCompletionMessageParam {
  const extra = (msg as any)._extra as Record<string, unknown> | undefined;
  const reasoningContent = msg.reasoning_content || (extra?.reasoning_content as string | undefined);
  if (msg.role === "system") {
    return { role: "system", content: msg.content as string, ...extra };
  }
  if (msg.role === "tool") {
    return {
      role: "tool",
      tool_call_id: (msg as any).tool_call_id || "",
      content: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content),
      ...extra,
    };
  }
  if (msg.role === "assistant" && (msg as any).tool_calls) {
    const toolCalls = (msg as any).tool_calls;
    return {
      role: "assistant",
      content: typeof msg.content === "string" ? msg.content : null,
      tool_calls: toolCalls.map((tc: any) => ({
        id: tc.id,
        type: "function" as const,
        function: {
          name: tc.function?.name || tc.name,
          arguments: typeof tc.function?.arguments === "string"
            ? tc.function.arguments
            : JSON.stringify(tc.function?.arguments || tc.arguments || {}),
        },
      })),
      ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
      ...extra,
    };
  }
  return {
    role: msg.role === "assistant" ? "assistant" : "user",
    content: Array.isArray(msg.content) ? msg.content.map(block => block.type === 'text' ? { type: 'text', text: block.text } : { type: 'image_url', image_url: block.image_url }) : msg.content ?? "",
    ...(msg.role === "assistant" && reasoningContent ? { reasoning_content: reasoningContent } : {}),
    ...extra,
  } as OpenAI.ChatCompletionMessageParam;
}

function toOpenAITool(tool: ToolSchema): OpenAI.ChatCompletionTool {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters as Record<string, unknown>,
    },
  };
}

function parseOpenAIResponse(
  response: OpenAI.ChatCompletion,
): LLMResponse {
  const choice = response.choices?.[0];
  const msg = choice?.message;
  const rawContent = typeof msg?.content === "string" ? msg.content : "";
  const toolCalls = (msg?.tool_calls || []).map((tc) => ({
    id: tc.id,
    name: tc.function.name,
    arguments: safeParseJSON(tc.function.arguments),
  }));
  let reasoningContent = ((msg as any)?.reasoning_content as string | undefined) || "";
  let content = rawContent;
  if (!reasoningContent && /<\s*think(?:ing)?\s*>/i.test(rawContent)) {
    const blocks: string[] = [];
    content = rawContent.replace(/<\s*think(?:ing)?\s*>([\s\S]*?)<\s*\/\s*think(?:ing)?\s*>/gi, (_m, inner: string) => {
      if (inner) blocks.push(inner);
      return '';
    });
    if (blocks.length) reasoningContent = blocks.join('');
  }

  const result: LLMResponse = {
    content: content || null,
    ...(reasoningContent ? { reasoningContent } : {}),
    finishReason: choice?.finish_reason ?? "error",
    toolCalls,
    usage: {
      ...(response.usage ? { prompt_tokens: response.usage.prompt_tokens, completion_tokens: response.usage.completion_tokens, ...(response.usage.prompt_tokens_details?.cached_tokens !== undefined ? { cached_tokens: response.usage.prompt_tokens_details.cached_tokens } : {}) } : {}),
    },
    shouldExecuteTools: choice?.finish_reason === 'tool_calls' && toolCalls.length > 0,
    hasToolCalls: toolCalls.length > 0,
  };
  if (reasoningContent) {
    (result as any)._extra = { reasoning_content: reasoningContent };
  }
  return result;
}

function safeParseJSON(str: string): Record<string, unknown> {
  try {
    return JSON.parse(str);
  } catch {
    return {};
  }
}
