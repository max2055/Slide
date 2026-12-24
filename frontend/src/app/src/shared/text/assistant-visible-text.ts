import { normalizeLowercaseStringOrEmpty } from "../string-coerce.js";
import { findCodeRegions, isInsideCode } from "./code-regions.js";
import { stripModelSpecialTokens } from "./model-special-tokens.js";
import {
  stripReasoningTagsFromText,
  type ReasoningTagMode,
  type ReasoningTagTrim,
} from "./reasoning-tags.js";

const MEMORY_TAG_RE = /<\s*(\/?)\s*relevant[-_]memories\b[^<>]*>/gi;
const MEMORY_TAG_QUICK_RE = /<\s*\/?\s*relevant[-_]memories\b/i;

const TOOL_CALL_QUICK_RE = /<\s*\/?\s*(?:tool_call|tool_result|function_calls?|tool_calls)\b/i;
const TOOL_CALL_TAG_NAMES = new Set([
  "tool_call",
  "tool_result",
  "function_call",
  "function_calls",
  "tool_calls",
]);
const TOOL_CALL_JSON_PAYLOAD_START_RE =
  /^(?:\s+[A-Za-z_:][-A-Za-z0-9_:.]*\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))*\s*(?:\r?\n\s*)?[[{]/;
const TOOL_CALL_XML_PAYLOAD_START_RE =
  /^\s*(?:\r?\n\s*)?<(?:function|invoke|parameters?|arguments?)\b/i;

function scanQuoted(text: string, start: number, end: number, stopAtTag = false): number {
  let quoteChar: "'" | '"' | null = null;
  let isEscaped = false;
  for (let idx = start; idx < end; idx += 1) {
    const ch = text[idx];
    if (quoteChar !== null) {
      if (isEscaped) isEscaped = false;
      else if (ch === "\\") isEscaped = true;
      else if (ch === quoteChar) quoteChar = null;
      continue;
    }
    if (ch === '"' || ch === "'") quoteChar = ch;
    else if (stopAtTag && ch === "<") return -1;
    else if (stopAtTag && ch === ">") return idx;
  }
  return stopAtTag ? -1 : quoteChar !== null ? 1 : 0;
}

interface ParsedToolCallTag {
  contentStart: number;
  end: number;
  isClose: boolean;
  isSelfClosing: boolean;
  tagName: string;
  isTruncated: boolean;
}

function parseToolCallTagAt(text: string, start: number): ParsedToolCallTag | null {
  if (text[start] !== "<") return null;
  let cursor = start + 1;
  while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1;
  let isClose = false;
  if (text[cursor] === "/") {
    isClose = true;
    cursor += 1;
    while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1;
  }
  const nameStart = cursor;
  while (cursor < text.length && /[A-Za-z_]/.test(text[cursor])) cursor += 1;
  const tagName = normalizeLowercaseStringOrEmpty(text.slice(nameStart, cursor));
  const boundary = text[cursor];
  if (!TOOL_CALL_TAG_NAMES.has(tagName) || (boundary && !/[\s/>]/.test(boundary))) {
    return null;
  }
  const closeIndex = scanQuoted(text, cursor, text.length, true);
  if (closeIndex === -1) {
    return { contentStart: cursor, end: text.length, isClose, isSelfClosing: false, tagName, isTruncated: true };
  }
  return {
    contentStart: cursor,
    end: closeIndex + 1,
    isClose,
    isSelfClosing: !isClose && /\/\s*$/.test(text.slice(cursor, closeIndex)),
    tagName,
    isTruncated: false,
  };
}

export function stripToolCallXmlTags(text: string): string {
  if (!text || !TOOL_CALL_QUICK_RE.test(text)) return text;

  const codeRegions = findCodeRegions(text);
  let result = "";
  let lastIndex = 0;
  let inToolCallBlock = false;
  let toolCallContentStart = 0;
  let toolCallBlockTagName: string | null = null;
  const visibleTagBalance = new Map<string, number>();

  for (let idx = 0; idx < text.length; idx += 1) {
    if (text[idx] !== "<" || (!inToolCallBlock && isInsideCode(idx, codeRegions))) continue;
    const tag = parseToolCallTagAt(text, idx);
    if (!tag) continue;

    if (!inToolCallBlock) {
      result += text.slice(lastIndex, idx);
      if (tag.isClose) {
        if (tag.isTruncated) {
          result += text.slice(idx, tag.contentStart);
          lastIndex = tag.contentStart;
          idx = Math.max(idx, tag.contentStart - 1);
          continue;
        }
        const balance = visibleTagBalance.get(tag.tagName) ?? 0;
        if (balance > 0) {
          result += text.slice(idx, tag.end);
          visibleTagBalance.set(tag.tagName, balance - 1);
        }
      } else if (!tag.isSelfClosing) {
        const rest = text.slice(tag.isTruncated ? tag.contentStart : tag.end);
        const hasPayload =
          TOOL_CALL_JSON_PAYLOAD_START_RE.test(rest) ||
          (tag.tagName === "tool_call" && TOOL_CALL_XML_PAYLOAD_START_RE.test(rest));
        if (hasPayload) {
          inToolCallBlock = true;
          toolCallContentStart = tag.end;
          toolCallBlockTagName = tag.tagName;
          if (tag.isTruncated) {
            lastIndex = text.length;
            break;
          }
        } else {
          const preserveEnd = tag.isTruncated ? tag.contentStart : tag.end;
          result += text.slice(idx, preserveEnd);
          if (!tag.isTruncated) {
            visibleTagBalance.set(tag.tagName, (visibleTagBalance.get(tag.tagName) ?? 0) + 1);
          }
          lastIndex = preserveEnd;
          idx = Math.max(idx, preserveEnd - 1);
          continue;
        }
      }
    } else if (
      tag.isClose &&
      (tag.tagName === toolCallBlockTagName ||
        (toolCallBlockTagName === "tool_result" && tag.tagName === "tool_call")) &&
      scanQuoted(text, toolCallContentStart, idx) === 0
    ) {
      inToolCallBlock = false;
      toolCallBlockTagName = null;
    }

    lastIndex = tag.end;
    idx = Math.max(idx, tag.end - 1);
  }

  return inToolCallBlock ? result : result + text.slice(lastIndex);
}

function stripRelevantMemoriesTags(text: string): string {
  if (!text || !MEMORY_TAG_QUICK_RE.test(text)) return text;
  MEMORY_TAG_RE.lastIndex = 0;

  const codeRegions = findCodeRegions(text);
  let result = "";
  let lastIndex = 0;
  let openTag: { start: number; end: number } | undefined;

  for (const match of text.matchAll(MEMORY_TAG_RE)) {
    const idx = match.index ?? 0;
    if (isInsideCode(idx, codeRegions)) continue;
    const end = idx + match[0].length;
    if (match[1] !== "/") {
      openTag ??= { start: idx, end };
    } else {
      result += text.slice(lastIndex, openTag?.start ?? idx);
      lastIndex = end;
      openTag = undefined;
    }
  }

  return openTag
    ? result + text.slice(lastIndex, openTag.start) + text.slice(openTag.end)
    : result + text.slice(lastIndex);
}

export type AssistantVisibleTextSanitizerProfile = "delivery" | "history" | "internal-scaffolding";

const PIPELINE_OPTIONS: Record<
  AssistantVisibleTextSanitizerProfile,
  {
    finalTrim: ReasoningTagTrim;
    reasoningMode: ReasoningTagMode;
    reasoningTrim: ReasoningTagTrim;
    stageOrder: "reasoning-first" | "reasoning-last";
  }
> = {
  delivery: { finalTrim: "both", reasoningMode: "strict", reasoningTrim: "both", stageOrder: "reasoning-last" },
  history: { finalTrim: "none", reasoningMode: "strict", reasoningTrim: "none", stageOrder: "reasoning-last" },
  "internal-scaffolding": {
    finalTrim: "start",
    reasoningMode: "preserve",
    reasoningTrim: "start",
    stageOrder: "reasoning-first",
  },
};

export function sanitizeAssistantVisibleTextWithProfile(
  text: string,
  profile: AssistantVisibleTextSanitizerProfile = "delivery",
): string {
  if (!text) return text;
  const opts = PIPELINE_OPTIONS[profile];
  const stripReasoning = (value: string) =>
    stripReasoningTagsFromText(value, { mode: opts.reasoningMode, trim: opts.reasoningTrim });
  const stripScaffolding = (value: string) =>
    stripToolCallXmlTags(stripRelevantMemoriesTags(stripModelSpecialTokens(value)));
  const cleaned =
    opts.stageOrder === "reasoning-first"
      ? stripScaffolding(stripReasoning(text))
      : stripReasoning(stripScaffolding(text));
  if (opts.finalTrim === "none") return cleaned;
  return opts.finalTrim === "start" ? cleaned.trimStart() : cleaned.trim();
}

export function stripAssistantInternalScaffolding(text: string): string {
  return sanitizeAssistantVisibleTextWithProfile(text, "internal-scaffolding");
}
