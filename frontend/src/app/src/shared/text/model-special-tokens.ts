/** Strip recognized leaked model control tokens outside fenced/inline code regions. */
import { findCodeRegions, isInsideCode } from "./code-regions.js";

const MODEL_SPECIAL_TOKEN_RE =
  /<([|｜])(?:assistant|user|system|tool|im_start|im_end|im_sep|endoftext|begin_of_text|end_of_text|eot_id|start_header_id|end_header_id|tool_call_begin|tool_call_end|tool_call_result_begin|tool_call_result_end|begin▁of▁sentence|end▁of▁sentence|User|Assistant|tool▁calls▁begin|tool▁calls▁end|tool▁call▁begin|tool▁call▁end|tool▁sep|tool▁outputs▁begin|tool▁outputs▁end|tool▁output▁begin|tool▁output▁end)\1>/g;

export function stripModelSpecialTokens(text: string): string {
  if (!text) return text;
  MODEL_SPECIAL_TOKEN_RE.lastIndex = 0;
  if (!MODEL_SPECIAL_TOKEN_RE.test(text)) return text;
  MODEL_SPECIAL_TOKEN_RE.lastIndex = 0;
  const codeRegions = findCodeRegions(text);
  let out = "", cursor = 0;
  for (const match of text.matchAll(MODEL_SPECIAL_TOKEN_RE)) {
    const matched = match[0], start = match.index ?? 0, end = start + matched.length;
    out += text.slice(cursor, start);
    if (isInsideCode(start, codeRegions) || codeRegions.some(r => start < r.end && end > r.start)) out += matched;
    else if (text[start - 1] && text[end] && !/\s/.test(text[start - 1]) && !/\s/.test(text[end])) out += " ";
    cursor = end;
  }
  return out + text.slice(cursor);
}
