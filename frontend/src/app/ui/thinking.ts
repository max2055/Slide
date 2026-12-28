import { normalizeLowercaseStringOrEmpty } from "./string-coerce.ts";
import type { ModelReasoningConfig } from "./types.ts";

export type ThinkingCatalogEntry = {
  provider: string;
  id: string;
  reasoning?: boolean;
  reasoningConfig?: ModelReasoningConfig;
};

const BASE_THINKING_LEVELS = ["off", "low", "medium", "high"] as const;
const BINARY_THINKING_LEVELS = ["off", "on"] as const;
const CUSTOM_THINKING_TOKEN_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const ANTHROPIC_CLAUDE_46_MODEL_RE = /^claude-(?:opus|sonnet)-4(?:\.|-)6(?:$|[-.])/i;
const AMAZON_BEDROCK_CLAUDE_46_MODEL_RE = /claude-(?:opus|sonnet)-4(?:\.|-)6(?:$|[-.])/i;

const THINKING_OPTION_LABELS: Record<string, string> = {
  none: "None（关闭）",
  off: "Off（关闭）",
  on: "On（开启）",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  max: "Max",
  xhigh: "XHigh",
  adaptive: "Adaptive",
};

export function normalizeThinkingProviderId(provider?: string | null): string {
  if (!provider) return "";
  const normalized = normalizeLowercaseStringOrEmpty(provider);
  if (normalized === "z.ai" || normalized === "z-ai") return "zai";
  if (normalized === "bedrock" || normalized === "aws-bedrock") return "amazon-bedrock";
  return normalized;
}

export const isBinaryThinkingProvider = (provider?: string | null): boolean => normalizeThinkingProviderId(provider) === "zai";

export function normalizeThinkLevel(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const key = normalizeLowercaseStringOrEmpty(raw);
  if (!key) return undefined;
  const collapsed = key.replace(/[\s_-]+/g, "");
  if (collapsed === "adaptive" || collapsed === "auto") return "adaptive";
  if (collapsed === "xhigh" || collapsed === "extrahigh") return "xhigh";
  if (key === "none" || key === "off" || key === "on" || key === "max") return key;
  if (["min", "minimal", "think"].includes(key)) return "minimal";
  if (["low", "thinkhard", "think-hard", "think_hard"].includes(key)) return "low";
  if (["mid", "med", "medium", "thinkharder", "think-harder", "harder"].includes(key)) return "medium";
  if (["high", "ultrathink", "thinkhardest", "highest"].includes(key)) return "high";
  if (CUSTOM_THINKING_TOKEN_RE.test(key)) return key;
  return undefined;
}

export function formatThinkingOptionLabel(level: string): string {
  const normalized = normalizeLowercaseStringOrEmpty(level);
  if (THINKING_OPTION_LABELS[normalized]) return THINKING_OPTION_LABELS[normalized];
  return level.trim().split(/[-_]/g).map(p => (p ? p[0].toUpperCase() + p.slice(1) : p)).join(" ");
}

export function formatThinkingDefaultLabel(defaultLevel?: string | null): string {
  const trimmed = typeof defaultLevel === "string" ? defaultLevel.trim() : "";
  return trimmed ? `默认（${trimmed}）` : "默认（跟随模型）";
}

export const listThinkingLevelLabels = (provider?: string | null, _model?: string | null): readonly string[] =>
  isBinaryThinkingProvider(provider) ? BINARY_THINKING_LEVELS : BASE_THINKING_LEVELS;

export const formatThinkingLevels = (provider?: string | null): string => listThinkingLevelLabels(provider).join(", ");

export function resolveThinkingDefaultForModel(params: { provider: string; model: string; catalog?: ThinkingCatalogEntry[] }): string | undefined {
  const matched = params.catalog?.find((e) => e.provider === params.provider && e.id === params.model);
  if (matched?.reasoningConfig?.defaultLevel) return matched.reasoningConfig.defaultLevel;
  if (matched?.reasoningConfig?.protocol === "none" || matched?.reasoning === false) return undefined;
  const normalizedProvider = normalizeThinkingProviderId(params.provider);
  const modelId = params.model.trim();
  if (normalizedProvider === "anthropic" && ANTHROPIC_CLAUDE_46_MODEL_RE.test(modelId)) return "adaptive";
  if (normalizedProvider === "amazon-bedrock" && AMAZON_BEDROCK_CLAUDE_46_MODEL_RE.test(modelId)) return "adaptive";
  return matched?.reasoning ? "low" : undefined;
}
