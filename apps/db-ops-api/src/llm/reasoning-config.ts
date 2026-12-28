import {
  REASONING_PROTOCOLS,
  isValidReasoningLevelToken,
  type ModelReasoningConfig,
  type ReasoningProtocol,
} from '@slide/agent-core';
import type { LLMProvider } from '../llm-database-service.js';
import { modelParameterCatalog, modelProviderId } from './model-parameters.js';

const REASONING_PROTOCOL_SET = new Set<string>(REASONING_PROTOCOLS);
const MAX_REASONING_LEVELS = 12;

export function isReasoningProtocol(value: unknown): value is ReasoningProtocol {
  return typeof value === 'string' && REASONING_PROTOCOL_SET.has(value);
}

/** Strict allowlist sanitizer for persisted/API model reasoning metadata. */
export function sanitizeModelReasoning(raw: unknown): ModelReasoningConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (!isReasoningProtocol(obj.protocol)) return undefined;
  if (obj.protocol === 'none') return { protocol: 'none' };
  const levels: string[] = [];
  const seen = new Set<string>();
  if (Array.isArray(obj.levels)) {
    for (const item of obj.levels) {
      if (!isValidReasoningLevelToken(item)) continue;
      const normalized = item.trim().toLowerCase();
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      levels.push(normalized);
      if (levels.length >= MAX_REASONING_LEVELS) break;
    }
  }
  const rawDefault = isValidReasoningLevelToken(obj.defaultLevel)
    ? obj.defaultLevel.trim().toLowerCase()
    : undefined;
  const defaultLevel = rawDefault && (levels.length === 0 || seen.has(rawDefault))
    ? rawDefault
    : undefined;
  return {
    protocol: obj.protocol,
    ...(levels.length ? { levels } : {}),
    ...(defaultLevel ? { defaultLevel } : {}),
  };
}

/** Strict input validator for provider configuration writes (rejects malformed fields). */
export function validateModelReasoning(raw: unknown): boolean {
  if (raw === undefined) return true;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (Object.keys(obj).some(key => !['protocol', 'levels', 'defaultLevel'].includes(key))) return false;
  if (!isReasoningProtocol(obj.protocol)) return false;
  let normalizedLevels: Set<string> | undefined;
  if (obj.levels !== undefined) {
    if (!Array.isArray(obj.levels) || obj.levels.length > MAX_REASONING_LEVELS) return false;
    if (obj.levels.some(item => !isValidReasoningLevelToken(item))) return false;
    if (obj.levels.length > 0) {
      normalizedLevels = new Set((obj.levels as string[]).map(item => item.trim().toLowerCase()));
    }
  }
  if (obj.defaultLevel !== undefined) {
    if (!isValidReasoningLevelToken(obj.defaultLevel)) return false;
    if (normalizedLevels && !normalizedLevels.has(obj.defaultLevel.trim().toLowerCase())) return false;
  }
  return true;
}

/**
 * Resolves effective reasoning config for a provider+model:
 * 1. Explicit stored model.reasoning (including explicit `{ protocol: 'none' }`)
 * 2. Built-in exact-ID catalog profile (for existing DB configs & known official models)
 * 3. undefined (no unsolicited reasoning params for unknown models)
 */
export function resolveModelReasoning(
  provider: Pick<LLMProvider, 'name' | 'api_base_url' | 'models_supported'>,
  modelId: string,
): ModelReasoningConfig | undefined {
  const selected = provider.models_supported?.find(m => m.id === modelId);
  if (selected?.reasoning !== undefined) return sanitizeModelReasoning(selected.reasoning);
  const providerId = modelProviderId(provider.name, provider.api_base_url ?? undefined, selected?.parameterProvider);
  const known = modelParameterCatalog(providerId).find(m => m.id === modelId);
  return sanitizeModelReasoning(known?.reasoning);
}
