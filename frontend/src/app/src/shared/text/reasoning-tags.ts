import { findCodeRegions, isInsideCode } from "./code-regions.js";
export type ReasoningTagMode = "strict" | "preserve";
export type ReasoningTagTrim = "none" | "start" | "both";

type OnTextRemoval = (start: number, end: number) => void;

const QUICK_TAG_RE = /<\s*\/?\s*(?:(?:antml:)?(?:think(?:ing)?|thought|final)|antthinking)\b/i;
const FINAL_TAG_RE = /<\s*\/?\s*(?:antml:)?final\b[^<>]*>/gi;
const THINKING_TAG_RE = /<\s*(\/?)\s*(?:(?:antml:)?(?:think(?:ing)?|thought)|antthinking)\b[^<>]*>/gi;

const applyTrim = (value: string, mode: ReasoningTagTrim): string =>
  mode === "none" ? value : mode === "start" ? value.trimStart() : value.trim();

export function stripReasoningTagsFromText(
  text: string,
  options?: { mode?: ReasoningTagMode; trim?: ReasoningTagTrim; onRemove?: OnTextRemoval },
): string {
  if (!text || !QUICK_TAG_RE.test(text)) return text;
  const mode = options?.mode ?? "strict";
  const trimMode = options?.trim ?? "both";
  const onRemove = options?.onRemove;

  let cleaned = text;
  if (FINAL_TAG_RE.test(cleaned)) {
    FINAL_TAG_RE.lastIndex = 0;
    const preCodeRegions = findCodeRegions(cleaned);
    const finalMatches = [...cleaned.matchAll(FINAL_TAG_RE)].map((m) => {
      const start = m.index ?? 0;
      return { start, length: m[0].length, inCode: isInsideCode(start, preCodeRegions) };
    });
    for (let i = finalMatches.length - 1; i >= 0; i--) {
      const m = finalMatches[i];
      if (!m.inCode) {
        onRemove?.(m.start, m.start + m.length);
        cleaned = cleaned.slice(0, m.start) + cleaned.slice(m.start + m.length);
      }
    }
  } else {
    FINAL_TAG_RE.lastIndex = 0;
  }

  const codeRegions = findCodeRegions(cleaned);
  THINKING_TAG_RE.lastIndex = 0;
  let result = "", lastIndex = 0, thinkingDepth = 0, retainedEnd = 0;
  const appendVisible = (end: number) => {
    if (lastIndex > retainedEnd) onRemove?.(result.length, result.length + lastIndex - retainedEnd);
    result += cleaned.slice(lastIndex, end);
    retainedEnd = end;
  };
  for (const match of cleaned.matchAll(THINKING_TAG_RE)) {
    const idx = match.index ?? 0;
    if (isInsideCode(idx, codeRegions)) continue;
    if (thinkingDepth === 0) appendVisible(idx);
    thinkingDepth = match[1] === "/" ? Math.max(0, thinkingDepth - 1) : thinkingDepth + 1;
    lastIndex = idx + match[0].length;
  }
  if (thinkingDepth === 0 || mode === "preserve") appendVisible(cleaned.length);
  else if (retainedEnd < cleaned.length) onRemove?.(result.length, result.length + cleaned.length - retainedEnd);
  return applyTrim(result, trimMode);
}

export function prepareAssistantMarkdown(text: string, onRemove?: OnTextRemoval): string {
  const trim = (input: string) => {
    if (!onRemove) return input.trim();
    const withoutTail = input.trimEnd();
    if (withoutTail.length < input.length) onRemove(withoutTail.length, input.length);
    const trimmed = withoutTail.trimStart();
    if (trimmed.length < withoutTail.length) onRemove(0, withoutTail.length - trimmed.length);
    return trimmed;
  };
  return trim(stripReasoningTagsFromText(trim(text), { mode: "preserve", trim: "none", onRemove }));
}
