import type { AgentRunSpec, LLMProvider } from './types.js';

export const REASONING_PROTOCOLS = [
  'none',
  'openai_effort',
  'deepseek_thinking',
  'enable_thinking',
  'chat_template_kwargs',
  'anthropic_thinking',
] as const;
export type ReasoningProtocol = (typeof REASONING_PROTOCOLS)[number];

export interface ModelReasoningConfig {
  protocol: ReasoningProtocol;
  levels?: string[];
  defaultLevel?: string;
}

const REASONING_LEVEL_TOKEN_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const DISABLE_REASONING_LEVELS = new Set(['none', 'off', 'disabled', 'false']);
const REASONING_LADDER_DESC = ['max', 'xhigh', 'high', 'medium', 'low', 'minimal'] as const;

export function isValidReasoningLevelToken(value: unknown): value is string {
  return typeof value === 'string' && REASONING_LEVEL_TOKEN_RE.test(value.trim());
}

export function isDisableReasoningLevel(level: string): boolean {
  return DISABLE_REASONING_LEVELS.has(level.trim().toLowerCase());
}

/**
 * Steps reasoning effort down one level after a reasoning-exhausted (`finishReason='length'`
 * with empty content) turn, honoring model-declared levels when available.
 */
export function stepDownReasoningEffort(
  current: string | undefined,
  supportedLevels?: readonly string[],
  allowDisable = false,
): string | undefined {
  const norm = current?.trim().toLowerCase();
  if (norm && isDisableReasoningLevel(norm)) return current;
  const supported = supportedLevels?.map(l => l.trim().toLowerCase()).filter(Boolean) ?? [];
  const disableCandidate = supported.find(l => isDisableReasoningLevel(l));
  const activeLadder = supported.length > 0
    ? REASONING_LADDER_DESC.filter(l => supported.includes(l))
    : [...REASONING_LADDER_DESC];
  if (!activeLadder.length) {
    return allowDisable ? disableCandidate : current;
  }
  if (!norm) {
    // Unknown/default thinking level -> move directly to 'low' or lowest active level.
    return activeLadder.includes('low') ? 'low' : activeLadder[activeLadder.length - 1];
  }
  const idx = activeLadder.indexOf(norm as (typeof REASONING_LADDER_DESC)[number]);
  if (idx >= 0 && idx < activeLadder.length - 1) return activeLadder[idx + 1];
  if (idx === -1) return activeLadder.includes('low') ? 'low' : activeLadder[activeLadder.length - 1];
  return allowDisable && disableCandidate ? disableCandidate : activeLadder[activeLadder.length - 1];
}

export interface ModelCapabilities {
  model: string;
  contextWindowTokens: number;
  maxOutputTokens?: number;
  preferredOutputTokens?: number;
  preferredTemperature?: number;
  supportsTools?: boolean;
  supportsVision?: boolean;
  reasoning?: ModelReasoningConfig;
  source: 'configuration' | 'catalog' | 'conservative-fallback';
  version: string;
}
export const UNKNOWN_CONTEXT_WINDOW = 8192;
export function isNativeOpenAIEndpoint(baseURL?: string): boolean {
  if (!baseURL) return true;
  try { const url = new URL(baseURL); return url.protocol === 'https:' && url.hostname === 'api.openai.com'; }
  catch { return false; }
}
export function openAIModelCapabilities(model: string): ModelCapabilities | undefined {
  const base = model.replace(/-\d{4}-\d{2}-\d{2}$/, '');
  const context = ({ 'gpt-4.1': 1_000_000, 'gpt-4.1-mini': 1_000_000, 'gpt-4.1-nano': 1_000_000,
    'gpt-4o': 128_000, 'gpt-4o-mini': 128_000, 'gpt-4': 8192, 'gpt-4-turbo': 128_000, 'gpt-3.5-turbo': 16385 } as Record<string, number>)[base];
  if (!context) return undefined;
  return { model, contextWindowTokens: context, maxOutputTokens: base.startsWith('gpt-4.1') ? 32768 : base === 'gpt-4' ? 8192 : 16384,
    supportsTools: true, supportsVision: !['gpt-4', 'gpt-3.5-turbo'].includes(base), source: 'catalog', version: 'openai-context/v1' };
}
const OUTPUT_CAP_MARGIN_TOKENS = 32_768;
const OUTPUT_CAP_MARGIN_SHARE = 4;
const OUTPUT_CAP_MIN_TOKENS = 1_024;

/**
 * Dynamically fits a request's output cap to the remaining room inside the model's context window,
 * reserving 25% of the remaining room (up to 32k tokens) as estimation margin while never dropping
 * below 1,024 tokens unless configured smaller.
 */
export function fitOutputCap(
  configuredMaxTokens: number,
  contextWindowTokens: number,
  estimatedInputTokens: number,
): number {
  if (!Number.isFinite(configuredMaxTokens) || configuredMaxTokens <= 0) return OUTPUT_CAP_MIN_TOKENS;
  if (!Number.isFinite(contextWindowTokens) || contextWindowTokens <= 0) return Math.trunc(configuredMaxTokens);
  const room = contextWindowTokens - Math.max(0, estimatedInputTokens);
  const margin = Math.min(OUTPUT_CAP_MARGIN_TOKENS, room / OUTPUT_CAP_MARGIN_SHARE);
  const fitted = Math.min(configuredMaxTokens, Math.floor(room - margin));
  return Math.max(Math.min(OUTPUT_CAP_MIN_TOKENS, Math.trunc(configuredMaxTokens)), fitted);
}

export function resolveContextConfig(spec: Pick<AgentRunSpec, 'model' | 'contextWindowTokens' | 'maxTokens'>, provider?: LLMProvider) {
  const profile = provider?.getModelCapabilities?.(spec.model);
  if (profile && profile.model !== spec.model) throw new Error('MODEL_CAPABILITY_MISMATCH');
  for (const value of [spec.contextWindowTokens, profile?.contextWindowTokens]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) throw new Error('INVALID_MODEL_CONTEXT');
  }
  const configuredWindow = Math.min(spec.contextWindowTokens ?? Infinity, profile?.contextWindowTokens ?? Infinity);
  const contextWindowTokens = configuredWindow === Infinity ? UNKNOWN_CONTEXT_WINDOW : configuredWindow;
  const maxTokens = spec.maxTokens ?? profile?.preferredOutputTokens ?? Math.min(4096, contextWindowTokens - 1025, profile?.maxOutputTokens ?? Infinity);
  if (![contextWindowTokens, maxTokens, profile?.maxOutputTokens ?? 1].every(n => Number.isSafeInteger(n) && n > 0) ||
    maxTokens + 1024 >= contextWindowTokens || (profile?.maxOutputTokens !== undefined && maxTokens > profile.maxOutputTokens)) {
    throw new Error('INVALID_MODEL_CONTEXT');
  }
  return { contextWindowTokens, maxTokens,
    source: spec.contextWindowTokens !== undefined ? 'configuration' as const : profile?.source ?? 'conservative-fallback' as const,
    version: profile?.version ?? 'unknown-window/v1' };
}
