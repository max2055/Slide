import { createHash } from 'node:crypto';
import { getEncoding } from 'js-tiktoken';
import type { Message, ToolSchema, LLMProvider } from './types.js';

export type TokenMethod = 'exact' | 'family-tokenizer' | 'conservative-heuristic';
export interface PromptTokenEstimate {
  tokens: number; rawTokens: number; method: TokenMethod; model: string; version: string;
  margin: { ratio: number; fixedTokens: number; floorTokens: number };
  calibrated?: boolean; fallbackReason?: string;
}
export interface FamilyTokenCounterOptions { calibrated?: boolean; ratio?: number; fixedTokens?: number; }
export const TOKEN_ESTIMATOR_VERSION = 'utf8-upper-bound/v1';
export const ADAPTIVE_TOKEN_ESTIMATOR_VERSION = 'adaptive-cjk-density/v1';
export const ANCHORED_TOKEN_ESTIMATOR_VERSION = 'provider-usage-anchored/v1';
export const FAMILY_TOKENIZER_VERSION = 'js-tiktoken/1.0.21;serialized-payload/v1';
export const CALIBRATED_FAMILY_TOKENIZER_VERSION = 'js-tiktoken/1.0.21;calibrated-framing/v1';

const DEFAULT_IMAGE_TOKENS = 1600;
const ADAPTIVE_ROLE_OVERHEAD = 6;
const ADAPTIVE_BLOCK_OVERHEAD = 4;

export const hasMedia = (messages: Message[]): boolean => messages.some(m => Array.isArray(m.content) && m.content.some(b => b.type !== 'text'));
export const tokenPayload = (messages: Message[], tools: unknown[]): string => JSON.stringify({ messages: messages.map(({ messageParts: _parts, ...message }) => message), tools });
export const conservativeTextTokens = (text: string | null): number => (text ? Buffer.byteLength(text, 'utf8') : 0);

/**
 * Estimates tokens for mixed ASCII/CJK text using calibrated character density
 * (ASCII ~4 chars/token, non-ASCII/CJK ~1.5 chars/token) instead of 1 UTF-8 byte = 1 token.
 */
export function estimateAdaptiveTextTokens(text: string | null | undefined): number {
  if (!text) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) ascii++;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) { nonAscii++; i++; }
    else nonAscii++;
  }
  return Math.ceil(ascii / 4 + nonAscii / 1.5);
}

export function estimateAdaptivePromptTokens(
  messages: Message[],
  tools: unknown[],
  model = 'unknown',
): PromptTokenEstimate {
  let rawTokens = 16;
  if (tools.length > 0) {
    rawTokens += estimateAdaptiveTextTokens(JSON.stringify(tools)) + ADAPTIVE_BLOCK_OVERHEAD;
  }
  for (const msg of messages) {
    rawTokens += ADAPTIVE_ROLE_OVERHEAD;
    if (typeof msg.content === 'string') {
      rawTokens += estimateAdaptiveTextTokens(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block.type === 'text') {
          rawTokens += estimateAdaptiveTextTokens(block.text) + ADAPTIVE_BLOCK_OVERHEAD;
        } else if (block.type === 'image_url') {
          const metaTokens = typeof block._meta?.tokens === 'number' && Number.isFinite(block._meta.tokens) && block._meta.tokens > 0
            ? Math.ceil(block._meta.tokens)
            : DEFAULT_IMAGE_TOKENS;
          rawTokens += metaTokens + ADAPTIVE_BLOCK_OVERHEAD;
        } else {
          rawTokens += estimateAdaptiveTextTokens(JSON.stringify(block)) + ADAPTIVE_BLOCK_OVERHEAD;
        }
      }
    }
    if (msg.reasoning_content) rawTokens += estimateAdaptiveTextTokens(msg.reasoning_content) + ADAPTIVE_BLOCK_OVERHEAD;
    if (msg.tool_calls?.length) rawTokens += estimateAdaptiveTextTokens(JSON.stringify(msg.tool_calls)) + ADAPTIVE_BLOCK_OVERHEAD;
    if (msg.name) rawTokens += estimateAdaptiveTextTokens(msg.name);
  }
  return {
    tokens: rawTokens,
    rawTokens,
    method: 'conservative-heuristic',
    model,
    version: ADAPTIVE_TOKEN_ESTIMATOR_VERSION,
    margin: { ratio: 0, fixedTokens: 0, floorTokens: rawTokens },
  };
}

export function conservativePromptEstimate(messages: Message[], tools: unknown[], model = 'unknown', fallbackReason?: string): PromptTokenEstimate {
  let rawTokens = 32 + Buffer.byteLength(JSON.stringify(tools), 'utf8');
  for (const { messageParts: _parts, ...payload } of messages) {
    rawTokens += 16 + Buffer.byteLength(JSON.stringify(payload), 'utf8');
    if (Array.isArray(payload.content)) rawTokens += payload.content.filter(b => b.type === 'image_url').length * 4096;
  }
  return { tokens: rawTokens, rawTokens, method: 'conservative-heuristic', model, version: TOKEN_ESTIMATOR_VERSION, margin: { ratio: 0, fixedTokens: 0, floorTokens: rawTokens }, ...(fallbackReason ? { fallbackReason } : {}) };
}

function validEstimate(v: PromptTokenEstimate, model: string): boolean {
  const ok = !!v && v.model === model && ['exact', 'family-tokenizer', 'conservative-heuristic'].includes(v.method)
    && typeof v.version === 'string' && v.version.length > 0 && v.version.length <= 256
    && Number.isSafeInteger(v.tokens) && v.tokens >= 0 && Number.isSafeInteger(v.rawTokens) && v.rawTokens >= 0
    && !!v.margin && Number.isFinite(v.margin.ratio) && v.margin.ratio >= 0
    && Number.isSafeInteger(v.margin.fixedTokens) && v.margin.fixedTokens >= 0
    && Number.isSafeInteger(v.margin.floorTokens) && v.margin.floorTokens >= 0
    && v.tokens >= Math.max(v.margin.floorTokens, Math.ceil(v.rawTokens * (1 + v.margin.ratio)) + v.margin.fixedTokens);
  if (!ok) return false;
  return v.method !== 'conservative-heuristic' || (v.version === TOKEN_ESTIMATOR_VERSION && v.margin.ratio === 0 && v.margin.fixedTokens === 0 && v.margin.floorTokens === v.rawTokens && v.tokens === v.rawTokens);
}

export function estimateWithProvider(messages: Message[], tools: ToolSchema[], model: string, provider?: LLMProvider): PromptTokenEstimate {
  const fallback = (reason: string) => conservativePromptEstimate(messages, tools, model, reason);
  if (hasMedia(messages)) return fallback('MEDIA_UNCALIBRATED');
  if (!provider?.countPromptTokens) return fallback('TOKENIZER_UNAVAILABLE');
  try {
    const value = provider.countPromptTokens(messages, tools, model);
    if (value === undefined) return fallback('TOKENIZER_UNSUPPORTED');
    if (typeof value === 'number') {
      if (!Number.isSafeInteger(value) || value < 0 || (value === 0 && (messages.length > 0 || tools.length > 0))) return fallback('TOKENIZER_INVALID');
      if (model !== provider.getDefaultModel()) return fallback('TOKENIZER_MODEL_MISMATCH');
      return { tokens: value, rawTokens: value, method: 'exact', model, version: 'legacy-provider-counter/v1', margin: { ratio: 0, fixedTokens: 0, floorTokens: 0 } };
    }
    if (!validEstimate(value, model) || (value.tokens === 0 && (messages.length > 0 || tools.length > 0))) return fallback('TOKENIZER_INVALID');
    const result = structuredClone(value);
    if (result.method === 'family-tokenizer' && result.calibrated !== true) {
      result.margin.floorTokens = Math.max(result.margin.floorTokens, fallback('CHAT_FRAMING_UNCALIBRATED').tokens);
      result.tokens = Math.max(result.tokens, result.margin.floorTokens);
    }
    return result;
  } catch { return fallback('TOKENIZER_FAILED'); }
}

type Encoding = 'cl100k_base' | 'o200k_base';
const encoders = new Map<Encoding, ReturnType<typeof getEncoding>>();

export function openAIEncoding(model: string): Encoding | undefined {
  if (/^(gpt-4o(?:-mini)?|gpt-4\.1(?:-mini|-nano)?)(?:-\d{4}-\d{2}-\d{2})?$/.test(model)) return 'o200k_base';
  if (/^(gpt-4|gpt-4-turbo|gpt-3\.5-turbo)(?:-\d{4}|-\d{4}-\d{2}-\d{2}|-preview)?$/.test(model)) return 'cl100k_base';
  return undefined;
}

export class FamilyTokenCounter {
  private cache = new Map<string, { rawTokens: number; expiresAt: number }>();
  private readonly calibrated: boolean;
  private readonly ratio: number;
  private readonly fixedTokens: number;

  constructor(options: FamilyTokenCounterOptions = {}) {
    this.calibrated = options.calibrated === true;
    this.ratio = options.ratio ?? 0.15;
    this.fixedTokens = options.fixedTokens ?? 128;
  }
  invalidate(): void { this.cache.clear(); }
  get size(): number { return this.cache.size; }

  count(messages: Message[], tools: ToolSchema[], model: string): PromptTokenEstimate | undefined {
    const encoding = openAIEncoding(model);
    if (!encoding || hasMedia(messages)) return undefined;
    const payload = tokenPayload(messages, tools);
    if (Buffer.byteLength(payload) > 1_000_000) return undefined;
    const versionPrefix = this.calibrated ? CALIBRATED_FAMILY_TOKENIZER_VERSION : FAMILY_TOKENIZER_VERSION;
    const key = createHash('sha256').update(`${versionPrefix}:${model}:${payload}`).digest('hex');
    const now = Date.now();
    for (const [id, entry] of this.cache) if (entry.expiresAt <= now) this.cache.delete(id);
    let rawTokens = this.cache.get(key)?.rawTokens;
    if (rawTokens === undefined) {
      let encoder = encoders.get(encoding);
      if (!encoder) { encoder = getEncoding(encoding); encoders.set(encoding, encoder); }
      rawTokens = encoder.encode(payload, [], []).length;
      if (this.cache.size >= 64) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(key, { rawTokens, expiresAt: now + 300_000 });
    }
    const floorTokens = this.calibrated ? rawTokens + messages.length * 8 : conservativePromptEstimate(messages, tools, model).tokens;
    const margin = { ratio: this.ratio, fixedTokens: this.fixedTokens, floorTokens };
    return {
      tokens: Math.max(floorTokens, Math.ceil(rawTokens * (1 + this.ratio)) + this.fixedTokens),
      rawTokens, method: 'family-tokenizer', model, version: `${versionPrefix};${encoding}`, margin,
      ...(this.calibrated ? { calibrated: true } : {}),
    };
  }
}
