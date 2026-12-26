import { normalizeLowercaseStringOrEmpty } from "./string-coerce.ts";

export type ThinkingCatalogEntry = { provider: string; id: string; reasoning?: boolean };

const BASE_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "adaptive"] as const;
const BINARY_THINKING_LEVELS = ["off", "on"] as const;
const ANTHROPIC_CLAUDE_46_MODEL_RE = /^claude-(?:opus|sonnet)-4(?:\.|-)6(?:$|[-.])/i;
const AMAZON_BEDROCK_CLAUDE_46_MODEL_RE = /claude-(?:opus|sonnet)-4(?:\.|-)6(?:$|[-.])/i;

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
  const collapsed = key.replace(/[\s_-]+/g, "");
  if (collapsed === "adaptive" || collapsed === "auto") return "adaptive";
  if (collapsed === "xhigh" || collapsed === "extrahigh") return "xhigh";
  if (key === "off") return "off";
  if (["on", "enable", "enabled", "low", "thinkhard", "think-hard", "think_hard"].includes(key)) return "low";
  if (["min", "minimal", "think"].includes(key)) return "minimal";
  if (["mid", "med", "medium", "thinkharder", "think-harder", "harder"].includes(key)) return "medium";
  if (["high", "ultra", "ultrathink", "thinkhardest", "highest", "max"].includes(key)) return "high";
  return undefined;
}

export const listThinkingLevelLabels = (provider?: string | null, _model?: string | null): readonly string[] =>
  isBinaryThinkingProvider(provider) ? BINARY_THINKING_LEVELS : BASE_THINKING_LEVELS;

export const formatThinkingLevels = (provider?: string | null): string => listThinkingLevelLabels(provider).join(", ");

export function resolveThinkingDefaultForModel(params: { provider: string; model: string; catalog?: ThinkingCatalogEntry[] }): string {
  const normalizedProvider = normalizeThinkingProviderId(params.provider);
  const modelId = params.model.trim();
  if (normalizedProvider === "anthropic" && ANTHROPIC_CLAUDE_46_MODEL_RE.test(modelId)) return "adaptive";
  if (normalizedProvider === "amazon-bedrock" && AMAZON_BEDROCK_CLAUDE_46_MODEL_RE.test(modelId)) return "adaptive";
  return params.catalog?.find((e) => e.provider === params.provider && e.id === params.model)?.reasoning ? "low" : "off";
}
