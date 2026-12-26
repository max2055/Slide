import parseBackticks from "markdown-it/lib/rules_inline/backticks.mjs";
import type { CodeRegion } from "../shared/text/code-regions.js";
import { createChatMarkdownParser } from "./parser.js";

const markdown = createChatMarkdownParser();
markdown.inline.ruler.at("backticks", (state, silent) => {
  const start = state.pos, tokenCount = state.tokens.length;
  const matched = parseBackticks(state, silent);
  const token = state.tokens.at(-1);
  if (matched && !silent && state.tokens.length > tokenCount && token?.type === "code_inline") {
    token.meta = { start, end: state.pos } satisfies CodeRegion;
  }
  return matched;
});

export function findMarkdownCodeRegions(text: string): CodeRegion[] {
  if (!/`|~~~| {4}|\t/.test(text)) return [];
  const lineOffsets = [0];
  for (const newline of text.matchAll(/\r\n?|\n/g)) lineOffsets.push(newline.index + newline[0].length);
  const regions: CodeRegion[] = [];
  let tableRow: [number, number] | null = null, nextTableTick = 0;
  for (const token of markdown.parse(text, {})) {
    if (token.type === "fence" || token.type === "code_block") {
      regions.push({ start: lineOffsets[token.map[0]], end: lineOffsets[token.map[1]] ?? text.length });
      continue;
    }
    if (token.type === "tr_open") { tableRow = token.map; nextTableTick = tableRow ? lineOffsets[tableRow[0]] : 0; continue; }
    if (token.type === "tr_close") { tableRow = null; continue; }
    if (token.type !== "inline" || !token.content.includes("`")) continue;
    const lines = token.map ?? tableRow;
    if (!lines) continue;
    const lineEnd = lineOffsets[lines[1]] ?? text.length;
    let sourceOffset = token.map ? lineOffsets[lines[0]] : nextTableTick;
    const tickOffsets = new Map<number, number>();
    for (const tick of token.content.matchAll(/`/g)) {
      const offset = text.indexOf("`", sourceOffset);
      if (offset < 0 || offset >= lineEnd) break;
      tickOffsets.set(tick.index, offset);
      sourceOffset = offset + 1;
    }
    if (!token.map) nextTableTick = sourceOffset;
    for (const child of token.children ?? []) {
      if (child.type !== "code_inline" || !child.meta) continue;
      const start = tickOffsets.get((child.meta as CodeRegion).start), lastTick = tickOffsets.get((child.meta as CodeRegion).end - 1);
      if (start !== undefined && lastTick !== undefined) regions.push({ start, end: lastTick + 1 });
    }
  }
  return regions;
}
